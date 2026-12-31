import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, opendir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const { AbortController, AbortSignal } = globalThis;

const MAX_BUFFER = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 45_000;

/**
 * 受保护的文件/目录名模式。扫描与删除两侧共用同一份清单：
 * 扫描命中计入 `skippedProtected` 且不计入可回收字节；删除前再次匹配并跳过。
 */
export const PROTECTED_NAME_PATTERNS = [
  '.git',
  '.env*',
  '*.db', '*.db-wal', '*.db-shm', '*.db-journal',
  '*.sqlite*',
  '*.kdbx', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore',
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'authorized_keys', 'known_hosts',
  '.npmrc', '.pypirc', '.netrc', '.git-credentials', 'credentials.json',
  'secrets.json', 'secrets.yaml', 'secrets.yml', 'api_database.env',
  'User Data', 'WeChat Files', 'Tencent Files', 'Telegram', 'Discord',
];

const activeChildren = new Set();

export function canonicalizePath(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  if (process.platform === 'win32') {
    let value = trimmed;
    value = value.replace(/^\\\\\?\\/i, '');
    value = value.replace(/\//g, '\\');
    if (!/^[a-zA-Z]:\\/.test(value)) return null;
    if (value.slice(3).split('\\').some((part) => /[<>:"|?*\p{Cc}]|[. ]$/u.test(part))) return null;
    const resolved = path.win32.resolve(value);
    return resolved.length > 3 ? resolved.replace(/[\\]+$/, '') : resolved;
  }
  if (!path.isAbsolute(trimmed)) return null;
  return path.resolve(trimmed);
}

export function isSameOrInside(candidate, root) {
  const child = canonicalizePath(candidate);
  const parent = canonicalizePath(root);
  if (!child || !parent) return false;
  if (process.platform === 'win32') {
    const a = child.toLowerCase();
    const b = parent.toLowerCase();
    if (a === b) return true;
    return a.startsWith(b.endsWith('\\') ? b : `${b}\\`);
  }
  return child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
}

function basenameMatches(name) {
  const lower = name.toLowerCase();
  for (const pattern of PROTECTED_NAME_PATTERNS) {
    if (wildcardMatch(lower, pattern)) return true;
  }
  return false;
}

function wildcardMatch(value, pattern) {
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (i < value.length) {
    if (j < pattern.length && (pattern[j] === '?' || pattern[j] === value[i])) {
      i += 1;
      j += 1;
    } else if (j < pattern.length && pattern[j] === '*') {
      star = j;
      j += 1;
      mark = i;
    } else if (star !== -1) {
      j = star + 1;
      i = mark + 1;
      mark = i;
    } else {
      return false;
    }
  }
  while (j < pattern.length && pattern[j] === '*') j += 1;
  return j === pattern.length;
}

function systemDriveRoots() {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const programData = process.env.ProgramData || 'C:\\ProgramData';
  return [systemRoot, programFiles, programFilesX86, programData];
}

/**
 * 判定目标是否受保护。返回 `{ protected, reason }`。
 *
 * 保护是不对称的：宁可多判保护，也不把宿主数据、密钥或系统目录当成可清理项。
 */
export function isProtectedPath(targetPath, options = {}) {
  const canonical = canonicalizePath(targetPath);
  if (!canonical) return { protected: true, reason: 'invalid-path' };

  const platform = options.platform || process.platform;
  const separator = platform === 'win32' ? /[\\/]+/ : /\/+/;
  const segments = canonical.split(separator).filter(Boolean);
  if (segments.some((segment) => segment.toLowerCase() === '.git')) {
    return { protected: true, reason: 'git-metadata' };
  }

  const roots = [];
  if (typeof options.baseDataDir === 'string' && options.baseDataDir.trim()) {
    roots.push([options.baseDataDir, 'app-data']);
  }
  if (typeof options.storageDir === 'string' && options.storageDir.trim()) {
    roots.push([options.storageDir, 'storage-root']);
  }
  for (const root of Array.isArray(options.protectedRoots) ? options.protectedRoots : []) {
    if (typeof root === 'string' && root.trim()) roots.push([root, 'protected-root']);
  }
  for (const [root, reason] of roots) {
    if (isSameOrInside(canonical, root)) return { protected: true, reason };
  }

  if (platform === 'win32') {
    const parsed = path.win32.parse(canonical);
    if (canonical.toLowerCase() === parsed.root.toLowerCase()) {
      return { protected: true, reason: 'drive-root' };
    }
    for (const root of ['C:\\Windows', ...systemDriveRoots()]) {
      if (isSameOrInside(canonical, root)) return { protected: true, reason: 'system-root' };
    }
  }

  const home = typeof options.homedir === 'string' ? options.homedir : os.homedir();
  const canonicalHome = home ? canonicalizePath(home) : null;
  if (canonicalHome && isSameOrInside(canonical, canonicalHome)) {
    if (canonical.toLowerCase() === canonicalHome.toLowerCase()) {
      return { protected: true, reason: 'user-profile-root' };
    }
  }
  const secretDirs = ['.ssh', '.aws', '.kube', '.docker', '.gnupg', '.azure', 'Documents', 'Downloads', 'Desktop', 'Pictures', 'Videos', 'OneDrive'];
  for (const name of secretDirs) {
    const target = path.join(home, name);
    if (isSameOrInside(canonical, target)) return { protected: true, reason: 'user-profile-secret' };
  }
  for (const name of [path.join('.config', 'gh'), path.join('.config', 'gcloud'), path.join('.config', 'containers')]) {
    if (isSameOrInside(canonical, path.join(home, name))) {
      return { protected: true, reason: 'user-profile-secret' };
    }
  }

  if (segments.some(basenameMatches)) {
    return { protected: true, reason: 'secret-file' };
  }
  return { protected: false, reason: null };
}

function windowsRoot() {
  return [process.env.SystemRoot, process.env.WINDIR]
    .find((value) => value && isLocalAbsolute(value)) || 'C:\\Windows';
}

function isLocalAbsolute(value) {
  return typeof value === 'string'
    && path.isAbsolute(value)
    && (process.platform !== 'win32' || /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\/.test(value));
}

function powershellExe() {
  return path.join(windowsRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function windowsProcessOptions(file) {
  const root = windowsRoot();
  // libuv 会自动补入部分 Windows 变量，这里显式清空，避免子进程继承用户身份与私自目录。
  const env = {
    SystemRoot: root,
    WINDIR: root,
    TEMP: '',
    TMP: '',
    PATH: '',
    HOMEDRIVE: '',
    HOMEPATH: '',
    LOGONSERVER: '',
    SYSTEMDRIVE: '',
    USERDOMAIN: '',
    USERNAME: '',
    USERPROFILE: '',
  };
  for (const key of ['TEMP', 'TMP']) {
    const directory = process.env[key];
    if (directory && isLocalAbsolute(directory)) env[key] = directory;
  }
  const executable = path.basename(file).toLowerCase();
  if (executable === 'powershell.exe') {
    // Windows PowerShell 5.1 启动需要非空配置目录，只提供系统目录。
    env.USERPROFILE = root;
    env.PSModulePath = path.join(path.dirname(file), 'Modules');
  }
  return { cwd: path.dirname(file), env, windowsHide: true };
}

function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    const taskkill = path.join(windowsRoot(), 'System32', 'taskkill.exe');
    execFileSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
      ...windowsProcessOptions(taskkill),
      timeout: 1000,
      stdio: 'ignore',
    });
  } catch {
    child.kill('SIGKILL');
  }
}

function runPowerShell(script, options = {}) {
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs >= 1000
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const signal = options.signal;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('磁盘探测已取消。'));
      return;
    }
    const executable = powershellExe();
    const child = spawn(
      executable,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', '-'],
      { ...windowsProcessOptions(executable), stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const output = [];
    const errorOutput = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stopped = false;

    const stop = (reason) => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      activeChildren.delete(stop);
      signal?.removeEventListener('abort', onAbort);
      killTree(child);
      try {
        child.stdout.destroy();
        child.stderr.destroy();
      } catch {
        // 管道已关闭时忽略。
      }
      reject(reason instanceof Error ? reason : new Error(String(reason)));
    };
    const onAbort = () => stop(signal.reason ?? new Error('磁盘探测已取消。'));
    const timer = setTimeout(() => stop(new Error('磁盘探测超时。')), timeoutMs);
    activeChildren.add(stop);
    signal?.addEventListener('abort', onAbort, { once: true });

    child.once('error', (error) => stop(error));
    child.once('close', (code) => {
      if (stopped) return;
      clearTimeout(timer);
      activeChildren.delete(stop);
      signal?.removeEventListener('abort', onAbort);
      if (code !== 0) {
        reject(new Error(`PowerShell 退出码 ${code}：${Buffer.concat(errorOutput).toString('utf8').trim()}`));
        return;
      }
      const stdout = Buffer.concat(output).toString('utf8');
      if (!stdout.trim() && errorOutput.length > 0) {
        reject(new Error(Buffer.concat(errorOutput).toString('utf8').trim()));
        return;
      }
      resolve(stdout);
    });
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_BUFFER) stop(new Error('磁盘探测输出过大。'));
      else output.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_BUFFER) stop(new Error('磁盘探测错误输出过大。'));
      else errorOutput.push(chunk);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(script, 'utf8');
  });
}

const CSHARP_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class DcWin32DiskOps {
  const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
  const uint FILE_ATTRIBUTE_UNPINNED = 0x100000;
  const uint FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS = 0x400000;
  const uint SKIP_ATTRIBUTES = FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_UNPINNED | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS;
  const int FILE_ATTRIBUTE_DIRECTORY = 0x10;
  const uint FILE_READ_ATTRIBUTES = 0x0080;
  const uint FILE_LIST_DIRECTORY = 0x0001;
  const uint DELETE = 0x00010000;
  const uint OPEN_EXISTING = 3;
  const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
  const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
  const uint INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF;
  const uint FILE_SHARE_NO_DELETE = 0x00000003;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct WIN32_FIND_DATA {
    public uint dwFileAttributes;
    public uint ftCreationLow, ftCreationHigh;
    public uint ftAccessLow, ftAccessHigh;
    public uint ftWriteLow, ftWriteHigh;
    public uint nFileSizeHigh, nFileSizeLow;
    public uint dwReserved0, dwReserved1;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string cFileName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string cAlternateFileName;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct BY_HANDLE_FILE_INFORMATION {
    public uint dwFileAttributes;
    public uint ftCreationLow, ftCreationHigh;
    public uint ftAccessLow, ftAccessHigh;
    public uint ftWriteLow, ftWriteHigh;
    public uint dwVolumeSerialNumber;
    public uint nFileSizeHigh, nFileSizeLow;
    public uint nNumberOfLinks;
    public uint nFileIndexHigh, nFileIndexLow;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct FILE_DISPOSITION_INFO { public byte DeleteFile; }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr FindFirstFileW(string pattern, out WIN32_FIND_DATA data);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool FindNextFileW(IntPtr handle, out WIN32_FIND_DATA data);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool FindClose(IntPtr handle);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFileAttributesW(string path);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(IntPtr handle, out BY_HANDLE_FILE_INFORMATION info);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFinalPathNameByHandleW(IntPtr handle, StringBuilder name, uint length, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(IntPtr handle, int infoClass, ref FILE_DISPOSITION_INFO info, uint size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern uint GetDriveTypeW(string root);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern bool GetVolumeNameForVolumeMountPointW(string mountPoint, StringBuilder volumeName, uint bufferLength);
  static readonly IntPtr INVALID = new IntPtr(-1);

  class Agg {
    public long LogicalBytes, ReclaimableBytes, ExternalLinkBytes;
    public int FileCount, Entries, SkippedReparse, SkippedProtected;
    public bool Truncated;
    public string CanonicalPath;
    public long LastWriteMs;
    public Dictionary<string, long[]> Links = new Dictionary<string, long[]>();
    public List<Entry> Snapshot = new List<Entry>();
  }
  class Identity { public uint Vol, Hi, Lo, Links; public bool Has; }
  class Entry {
    public string Path;
    public uint Vol, Hi, Lo, Links;
    public long Size, Modified;
    public bool Directory;
  }

  sealed class DirectoryPins : IDisposable {
    public readonly List<IntPtr> Handles = new List<IntPtr>();
    public bool Open(string directory, Dictionary<string, Entry> expected = null) {
      if (String.IsNullOrEmpty(directory)) return true;
      var parent = System.IO.Path.GetDirectoryName(directory);
      if (!Open(parent, expected)) return false;
      uint attrs = GetFileAttributesW(directory);
      if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & SKIP_ATTRIBUTES) != 0) return false;
      var handle = OpenMetadata(directory, FILE_SHARE_NO_DELETE, true);
      if (handle == INVALID) return false;
      Handles.Add(handle);
      BY_HANDLE_FILE_INFORMATION info;
      Entry entry;
      return GetFileInformationByHandle(handle, out info)
        && (info.dwFileAttributes & (SKIP_ATTRIBUTES | FILE_ATTRIBUTE_DIRECTORY)) == FILE_ATTRIBUTE_DIRECTORY
        && (expected == null || !expected.TryGetValue(directory, out entry)
          || SameEntry(info, entry));
    }
    public void Dispose() {
      for (int i = Handles.Count - 1; i >= 0; i--) CloseHandle(Handles[i]);
    }
  }

  static IntPtr OpenMetadata(string path, uint sharing, bool listDirectory = false) {
    return CreateFileW(path, FILE_READ_ATTRIBUTES | (listDirectory ? FILE_LIST_DIRECTORY : 0), sharing, IntPtr.Zero, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
  }

  static Entry Observe(string path, BY_HANDLE_FILE_INFORMATION info) {
    return new Entry {
      Path = path, Vol = info.dwVolumeSerialNumber, Hi = info.nFileIndexHigh, Lo = info.nFileIndexLow,
      Links = info.nNumberOfLinks, Size = (long)(((ulong)info.nFileSizeHigh << 32) | info.nFileSizeLow),
      Modified = (long)(((ulong)info.ftWriteHigh << 32) | info.ftWriteLow),
      Directory = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0
    };
  }

  static string FinalPath(IntPtr handle) {
    var name = new StringBuilder(32768);
    uint length = GetFinalPathNameByHandleW(handle, name, 32768, 0);
    return length > 0 && length < name.Capacity ? name.ToString() : null;
  }

  static string Fingerprint(Agg agg) {
    var entries = new List<string>();
    foreach (Entry e in agg.Snapshot) {
      entries.Add(B64(e.Path) + ":" + e.Vol + ":" + e.Hi + ":" + e.Lo + ":" + e.Links + ":" + e.Size + ":" + e.Modified + ":" + e.Directory);
    }
    entries.Sort(StringComparer.Ordinal);
    using (var hash = System.Security.Cryptography.SHA256.Create()) {
      return Convert.ToBase64String(hash.ComputeHash(Encoding.UTF8.GetBytes(String.Join("\n", entries))));
    }
  }

  static long ToUnixMs(uint low, uint high) {
    long ft = ((long)high << 32) | low;
    if (ft == 0) return 0;
    return ft / 10000L - 11644473600000L;
  }
  static string Join(string parent, string name) {
    if (parent.EndsWith("\\")) return parent + name;
    return parent + "\\" + name;
  }
  static string J(string value) {
    if (value == null) return "null";
    var sb = new StringBuilder("\"");
    foreach (char c in value) {
      if (c == '\\') sb.Append("\\\\");
      else if (c == '"') sb.Append("\\\"");
      else if (c == '\n') sb.Append("\\n");
      else if (c == '\r') sb.Append("\\r");
      else if (c == '\t') sb.Append("\\t");
      else if (c < 32) sb.Append("\\u").Append(((int)c).ToString("x4"));
      else sb.Append(c);
    }
    return sb.Append("\"").ToString();
  }
  static string B64(string value) {
    if (value == null) return "";
    return Convert.ToBase64String(Encoding.UTF8.GetBytes(value));
  }
  static string UnB64(string value) {
    return Encoding.UTF8.GetString(Convert.FromBase64String(value));
  }
  static bool MatchName(string name, string pattern) {
    string s = name.ToLowerInvariant();
    string p = pattern.ToLowerInvariant();
    int i = 0, j = 0, star = -1, mark = 0;
    while (i < s.Length) {
      if (j < p.Length && (p[j] == '?' || p[j] == s[i])) { i++; j++; }
      else if (j < p.Length && p[j] == '*') { star = j; j++; mark = i; }
      else if (star != -1) { j = star + 1; i = mark + 1; mark = i; }
      else return false;
    }
    while (j < p.Length && p[j] == '*') j++;
    return j == p.Length;
  }
  static bool IsProtectedName(string name, string[] patterns) {
    for (int i = 0; i < patterns.Length; i++) {
      if (patterns[i].Length > 0 && MatchName(name, patterns[i])) return true;
    }
    return false;
  }
  static void AddFile(Agg agg, Entry entry) {
    agg.FileCount++;
    agg.LogicalBytes += entry.Size;
    string key = entry.Vol + ":" + entry.Hi + ":" + entry.Lo;
    long nlink = entry.Links > 0 ? entry.Links : long.MaxValue;
    long[] link;
    if (!agg.Links.TryGetValue(key, out link)) {
      link = new long[] { entry.Size, 0, nlink };
      agg.Links[key] = link;
    }
    link[1]++;
    if (nlink > link[2]) link[2] = nlink;
  }
  static void Walk(Agg agg, string path, int depth, int maxDepth, int maxEntries, string[] patterns) {
    if (depth > maxDepth || agg.Entries++ >= maxEntries) { agg.Truncated = true; return; }
    uint attrs = GetFileAttributesW(path);
    if (attrs == INVALID_FILE_ATTRIBUTES) { agg.Truncated = true; return; }
    if ((attrs & SKIP_ATTRIBUTES) != 0) { agg.SkippedReparse++; return; }
    var pin = OpenMetadata(path, FILE_SHARE_NO_DELETE, (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0);
    if (pin == INVALID) { agg.Truncated = true; return; }
    try {
      BY_HANDLE_FILE_INFORMATION info;
      if (!GetFileInformationByHandle(pin, out info)) { agg.Truncated = true; return; }
      if ((info.dwFileAttributes & SKIP_ATTRIBUTES) != 0) { agg.SkippedReparse++; return; }
      if (depth == 0) {
        agg.CanonicalPath = FinalPath(pin);
        if (agg.CanonicalPath == null) { agg.Truncated = true; return; }
      }
      var entry = Observe(path, info);
      long mtime = ToUnixMs(info.ftWriteLow, info.ftWriteHigh);
      if (mtime > agg.LastWriteMs) agg.LastWriteMs = mtime;
      if (entry.Directory) WalkChildren(agg, path, depth, maxDepth, maxEntries, patterns);
      else AddFile(agg, entry);
      agg.Snapshot.Add(entry);
    } finally {
      CloseHandle(pin);
    }
  }
  static void WalkChildren(Agg agg, string path, int depth, int maxDepth, int maxEntries, string[] patterns) {
    WIN32_FIND_DATA data;
    IntPtr handle = FindFirstFileW(Join(path, "*"), out data);
    if (handle == INVALID) {
      if (Marshal.GetLastWin32Error() != 2) agg.Truncated = true;
      return;
    }
    try {
      do {
        string name = data.cFileName;
        if (name == null || name == "." || name == "..") continue;
        if (agg.Truncated || agg.Entries >= maxEntries) { agg.Truncated = true; return; }
        uint childAttrs = data.dwFileAttributes;
        string child = Join(path, name);
        if ((childAttrs & SKIP_ATTRIBUTES) != 0) { agg.Entries++; agg.SkippedReparse++; continue; }
        if (IsProtectedName(name, patterns)) { agg.Entries++; agg.SkippedProtected++; continue; }
        Walk(agg, child, depth + 1, maxDepth, maxEntries, patterns);
      } while (FindNextFileW(handle, out data));
      if (Marshal.GetLastWin32Error() != 18) agg.Truncated = true;
    } finally {
      FindClose(handle);
    }
  }
  static void Finish(Agg agg) {
    foreach (KeyValuePair<string, long[]> pair in agg.Links) {
      long[] link = pair.Value;
      if (link[1] >= link[2]) agg.ReclaimableBytes += link[0];
      else agg.ExternalLinkBytes += link[0];
    }
  }
  static void AppendAgg(StringBuilder sb, Agg agg) {
    sb.Append(",\"logicalBytes\":").Append(agg.LogicalBytes)
      .Append(",\"reclaimableBytes\":").Append(agg.ReclaimableBytes)
      .Append(",\"externalLinkBytes\":").Append(agg.ExternalLinkBytes)
      .Append(",\"fileCount\":").Append(agg.FileCount)
      .Append(",\"uniqueFiles\":").Append(agg.Links.Count)
      .Append(",\"skippedReparsePoints\":").Append(agg.SkippedReparse)
      .Append(",\"skippedProtected\":").Append(agg.SkippedProtected)
      .Append(",\"canonicalPath\":").Append(J(agg.CanonicalPath))
      .Append(",\"fingerprint\":").Append(J(Fingerprint(agg)))
      .Append(",\"truncated\":").Append(agg.Truncated ? "true" : "false");
  }
  static void AppendIdentity(StringBuilder sb, Identity id) {
    if (id != null && id.Has) {
      sb.Append(",\"identity\":{\"volumeSerial\":").Append(id.Vol)
        .Append(",\"fileIndexHigh\":").Append(id.Hi)
        .Append(",\"fileIndexLow\":").Append(id.Lo)
        .Append(",\"numberOfLinks\":").Append(id.Links).Append("}");
    } else {
      sb.Append(",\"identity\":null");
    }
  }
  static string ScanSingle(string target, int maxDepth, int maxEntries, string[] patterns) {
    using (var pins = new DirectoryPins()) {
      if (!pins.Open(System.IO.Path.GetDirectoryName(target))) {
        return "{\"ok\":true,\"results\":[{\"path\":" + J(target) + ",\"rootIsReparse\":true}]}";
      }
      return ScanPinned(target, maxDepth, maxEntries, patterns);
    }
  }
  static string ScanPinned(string target, int maxDepth, int maxEntries, string[] patterns) {
    uint attrs = GetFileAttributesW(target);
    var sb = new StringBuilder("{\"ok\":true,\"results\":[");
    if (attrs == INVALID_FILE_ATTRIBUTES) {
      sb.Append("{\"path\":").Append(J(target)).Append(",\"error\":\"not-found\"}");
    } else {
      bool isDir = (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
      bool isReparse = (attrs & SKIP_ATTRIBUTES) != 0;
      var agg = new Agg();
      if (isReparse) agg.SkippedReparse = 1;
      else Walk(agg, target, 0, maxDepth, maxEntries, patterns);
      Entry root = agg.Snapshot.Count > 0 ? agg.Snapshot[agg.Snapshot.Count - 1] : null;
      Identity id = root == null ? null : new Identity { Vol = root.Vol, Hi = root.Hi, Lo = root.Lo, Links = root.Links, Has = true };
      Finish(agg);
      string volume = System.IO.Path.GetPathRoot(target);
      uint driveType = GetDriveTypeW(volume);
      long? quota = driveType == 3 ? RecycleQuota(volume) : null;
      sb.Append("{\"path\":").Append(J(target))
        .Append(",\"name\":").Append(J(System.IO.Path.GetFileName(target.TrimEnd('\\'))))
        .Append(",\"isDirectory\":").Append(isDir ? "true" : "false")
        .Append(",\"isReparse\":").Append(isReparse ? "true" : "false")
        .Append(",\"attrs\":").Append(attrs)
        .Append(",\"lastWriteTimeMs\":").Append(agg.LastWriteMs)
        .Append(",\"driveType\":").Append(driveType)
        .Append(",\"recycleQuotaBytes\":").Append(quota.HasValue ? quota.Value.ToString() : "null")
        .Append(",\"rootIsReparse\":").Append(isReparse ? "true" : "false");
      AppendIdentity(sb, id);
      AppendAgg(sb, agg);
      sb.Append("}");
    }
    sb.Append("]}");
    return sb.ToString();
  }
  static string Scan(string[] lines) {
    int maxDepth = 24, maxEntries = 20000;
    string patternsText = "";
    var targets = new List<string>();
    foreach (string line in lines) {
      int eq = line.IndexOf('=');
      if (eq < 0) continue;
      string key = line.Substring(0, eq);
      string value = line.Substring(eq + 1);
      if (key == "maxDepth") int.TryParse(value, out maxDepth);
      else if (key == "maxEntries") int.TryParse(value, out maxEntries);
      else if (key == "protected") patternsText = value;
      else if (key == "target") targets.Add(UnB64(value));
    }
    string[] patterns = patternsText.Length == 0 ? new string[0] : patternsText.Split('|');
    var sb = new StringBuilder("{\"ok\":true,\"results\":[");
    for (int i = 0; i < targets.Count; i++) {
      if (i > 0) sb.Append(',');
      string one = ScanSingle(targets[i], maxDepth, maxEntries, patterns);
      int inner = one.IndexOf("results\":[", StringComparison.Ordinal) + 10;
      int end = one.LastIndexOf("]}");
      sb.Append(one.Substring(inner, end - inner));
    }
    sb.Append("]}");
    return sb.ToString();
  }
  static string Children(string[] lines) {
    string target = null;
    int limit = 400;
    foreach (string line in lines) {
      if (line.StartsWith("path=")) target = UnB64(line.Substring(5));
      else if (line.StartsWith("limit=")) int.TryParse(line.Substring(6), out limit);
    }
    using (var pins = new DirectoryPins()) {
      if (target == null || !pins.Open(target)) return "{\"ok\":false}";
      var normalized = new StringBuilder(32768);
      uint length = GetFinalPathNameByHandleW(pins.Handles[pins.Handles.Count - 1], normalized, 32768, 0);
      if (length == 0 || length >= normalized.Capacity) return "{\"ok\":false}";
      var sb = new StringBuilder("{\"ok\":true,\"path\":").Append(J(normalized.ToString())).Append(",\"entries\":[");
      WIN32_FIND_DATA data;
      var find = FindFirstFileW(Join(target, "*"), out data);
      bool truncated = false;
      if (find != INVALID) {
        try {
          int count = 0;
          do {
            string name = data.cFileName;
            if (name == null || name == "." || name == "..") continue;
            if (count >= limit) { truncated = true; break; }
            if (count++ > 0) sb.Append(',');
            uint attrs = data.dwFileAttributes;
            sb.Append("{\"name\":").Append(J(name))
              .Append(",\"isDirectory\":").Append((attrs & FILE_ATTRIBUTE_DIRECTORY) != 0 ? "true" : "false")
              .Append(",\"isReparse\":").Append((attrs & SKIP_ATTRIBUTES) != 0 ? "true" : "false")
              .Append(",\"lastWriteTimeMs\":").Append(ToUnixMs(data.ftWriteLow, data.ftWriteHigh)).Append('}');
          } while (FindNextFileW(find, out data));
          if (!truncated && Marshal.GetLastWin32Error() != 18) return "{\"ok\":false}";
        } finally { FindClose(find); }
      } else if (Marshal.GetLastWin32Error() != 2) return "{\"ok\":false}";
      return sb.Append("],\"truncated\":").Append(truncated ? "true" : "false").Append('}').ToString();
    }
  }
  static long? RecycleQuota(string root) {
    long? quota = null;
    var volume = new StringBuilder(1024);
    if (!GetVolumeNameForVolumeMountPointW(root, volume, 1024)) return null;
    string name = volume.ToString().TrimEnd('\\');
    int idx = name.IndexOf("Volume{", StringComparison.OrdinalIgnoreCase);
    if (idx < 0) return null;
    string guid = name.Substring(idx + 6);
    using (Microsoft.Win32.RegistryKey key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(
      "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\" + guid)) {
      if (key == null) return null;
      if (String.Equals(Convert.ToString(key.GetValue("NukeOnDelete")), "1")) return 0;
      object capacity = key.GetValue("MaxCapacity");
      if (capacity == null) return null;
      long mb;
      if (long.TryParse(capacity.ToString(), out mb) && mb >= 0) quota = mb * 1024L * 1024L;
    }
    return quota;
  }
  static bool SameEntry(BY_HANDLE_FILE_INFORMATION info, Entry entry) {
    if (info.dwVolumeSerialNumber != entry.Vol || info.nFileIndexHigh != entry.Hi || info.nFileIndexLow != entry.Lo) return false;
    if (((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) != entry.Directory) return false;
    if (entry.Directory) return true;
    var actual = Observe(entry.Path, info);
    return actual.Size == entry.Size && actual.Links <= entry.Links && actual.Modified == entry.Modified;
  }
  static bool DeleteEntry(Entry entry, Dictionary<string, Entry> expected) {
    using (var pins = new DirectoryPins()) {
      if (!pins.Open(System.IO.Path.GetDirectoryName(entry.Path), expected)) return false;
      uint attrs = GetFileAttributesW(entry.Path);
      if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & SKIP_ATTRIBUTES) != 0) return false;
      var handle = CreateFileW(entry.Path, DELETE | FILE_READ_ATTRIBUTES, 1, IntPtr.Zero, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
      if (handle == INVALID) return false;
      try {
        BY_HANDLE_FILE_INFORMATION info;
        if (!GetFileInformationByHandle(handle, out info)
          || (info.dwFileAttributes & SKIP_ATTRIBUTES) != 0 || !SameEntry(info, entry)) return false;
        var disposition = new FILE_DISPOSITION_INFO { DeleteFile = 1 };
        return SetFileInformationByHandle(handle, 4, ref disposition, 1);
      } finally {
        CloseHandle(handle);
      }
    }
  }
  static string DeleteTree(string[] lines) {
    string target = null, fingerprint = null, patternsText = "";
    int maxEntries = 12000, maxDepth = 24;
    foreach (string line in lines) {
      int eq = line.IndexOf('=');
      if (eq < 0) continue;
      string key = line.Substring(0, eq);
      string value = line.Substring(eq + 1);
      if (key == "path") target = UnB64(value);
      else if (key == "fingerprint") fingerprint = value;
      else if (key == "protected") patternsText = value;
      else if (key == "maxEntries") int.TryParse(value, out maxEntries);
      else if (key == "maxDepth") int.TryParse(value, out maxDepth);
    }
    if (target == null || fingerprint == null) return "{\"ok\":false,\"reason\":\"missing-snapshot\"}";
    using (var pins = new DirectoryPins()) {
      if (!pins.Open(System.IO.Path.GetDirectoryName(target))) return "{\"ok\":false,\"reason\":\"reparse-ancestor\"}";
      var agg = new Agg();
      Walk(agg, target, 0, maxDepth, maxEntries, patternsText.Split('|'));
      if (agg.Truncated || agg.SkippedReparse > 0 || agg.SkippedProtected > 0 || Fingerprint(agg) != fingerprint) {
        return "{\"ok\":false,\"reason\":\"item-changed\"}";
      }
      var expected = new Dictionary<string, Entry>(StringComparer.OrdinalIgnoreCase);
      foreach (Entry entry in agg.Snapshot) expected.Add(entry.Path, entry);
      int files = 0, dirs = 0;
      foreach (Entry entry in agg.Snapshot) {
        if (!DeleteEntry(entry, expected)) {
          return "{\"ok\":false,\"reason\":\"delete-incomplete\",\"deletedFiles\":" + files + ",\"deletedDirs\":" + dirs + "}";
        }
        if (entry.Directory) dirs++; else files++;
      }
      return "{\"ok\":true,\"deleted\":true,\"deletedFiles\":" + files + ",\"deletedDirs\":" + dirs + "}";
    }
  }
  public static string Run(string payloadBase64) {
    string text = Encoding.UTF8.GetString(Convert.FromBase64String(payloadBase64));
    string[] lines = text.Split('\n');
    string op = null;
    foreach (string line in lines) {
      if (line.StartsWith("op=")) { op = line.Substring(3).Trim(); break; }
    }
    if (op == "scan") return Scan(lines);
    if (op == "children") return Children(lines);
    if (op == "delete") return DeleteTree(lines);
    return "{\"ok\":false,\"reason\":\"unknown-op\"}";
  }
}
`;

const CSHARP_BASE64 = Buffer.from(CSHARP_SOURCE, 'utf8').toString('base64');

// `-Command -` 按行解析 stdin，Windows PowerShell 5.1 的 here-string 在该模式下不稳定；
// C# 源码用 base64 单行声明，既避开引号问题，也保证逐行脚本可执行。
const PROLOGUE = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
$src = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${CSHARP_BASE64}'))
Add-Type -TypeDefinition $src -Language CSharp
`;

function buildScript(payloadText) {
  const payload = Buffer.from(payloadText, 'utf8').toString('base64');
  return `${PROLOGUE}[DcWin32DiskOps]::Run('${payload}')\n`;
}

function encodePath(value) {
  return Buffer.from(value, 'utf8').toString('base64');
}

async function runJson(payloadText, options) {
  const raw = await runPowerShell(buildScript(payloadText), options);
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('磁盘探测没有返回结果。');
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error('磁盘探测返回了无法解析的结果。');
  }
}

function resolveSignal(options) {
  return options?.signal instanceof AbortSignal ? options.signal : new AbortController().signal;
}

export async function listChildren(target, limit, options) {
  if (process.platform === 'win32') {
    const result = await runJson(`op=children\npath=${encodePath(target)}\nlimit=${limit}`, options);
    return result?.ok === true && canonicalizePath(result.path)
      ? { ...result, path: canonicalizePath(result.path) }
      : null;
  }
  const canonical = await realpath(target).catch(() => null);
  if (canonical !== target) return null;
  const directory = await opendir(target).catch(() => null);
  if (!directory) return null;
  const entries = [];
  let truncated = false;
  for await (const dirent of directory) {
    options?.signal?.throwIfAborted();
    if (entries.length >= limit) { truncated = true; break; }
    const stat = await lstat(path.join(target, dirent.name)).catch(() => null);
    if (stat) entries.push({
      name: dirent.name,
      isDirectory: stat.isDirectory(),
      isReparse: stat.isSymbolicLink(),
      lastWriteTimeMs: stat.mtimeMs,
    });
  }
  return { path: target, entries, truncated };
}

/**
 * 在 Windows 上以 Win32 句柄批量扫描目标；POSIX 环境退回 lstat 实现。
 * `mode` 目前只支持 `single`（每个目标聚合成一项）。
 */
export async function scanTargets(targets, options = {}) {
  const list = (Array.isArray(targets) ? targets : [])
    .map((target) => (typeof target === 'string' ? target : target?.path))
    .filter((target) => typeof target === 'string' && target.trim());
  if (!list.length) return [];
  if (process.platform !== 'win32') return scanTargetsPosix(list, options);
  const maxEntries = Number.isInteger(options.maxEntries) ? options.maxEntries : 20000;
  const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : 24;
  const patterns = (options.protectedPatterns ?? PROTECTED_NAME_PATTERNS).join('|');
  const payload = [
    'op=scan',
    `maxEntries=${maxEntries}`,
    `maxDepth=${maxDepth}`,
    `protected=${patterns}`,
    ...list.map((target) => `target=${encodePath(target)}`),
  ].join('\n');
  const result = await runJson(payload, {
    timeoutMs: options.timeoutMs,
    signal: resolveSignal(options),
  });
  return Array.isArray(result?.results) ? result.results : [];
}

async function scanTargetsPosix(targets, options = {}) {
  const patterns = options.protectedPatterns ?? PROTECTED_NAME_PATTERNS;
  const maxEntries = Number.isInteger(options.maxEntries) ? options.maxEntries : 20000;
  const results = [];
  for (const target of targets) {
    const signal = resolveSignal(options);
    signal.throwIfAborted?.();
    const item = {
      path: target,
      name: path.basename(target),
      isDirectory: false,
      isReparse: false,
      driveType: 3,
      recycleQuotaBytes: null,
      lastWriteTimeMs: 0,
      size: 0,
      logicalBytes: 0,
      reclaimableBytes: 0,
      externalLinkBytes: 0,
      fileCount: 0,
      uniqueFiles: 0,
      skippedReparsePoints: 0,
      skippedProtected: 0,
      truncated: false,
      identity: null,
      error: null,
    };
    const links = new Map();
    const snapshot = [];
    let entries = 0;
    const canonicalParent = await realpath(path.dirname(target)).catch(() => null);
    if (canonicalParent !== path.dirname(target)) {
      results.push({ path: target, rootIsReparse: true });
      continue;
    }
    const walk = async (entryPath, depth) => {
      signal.throwIfAborted();
      if (entries++ >= maxEntries || depth > (options.maxDepth ?? 24)) {
        item.truncated = true;
        return;
      }
      const stat = await lstat(entryPath, { bigint: true }).catch(() => null);
      if (!stat) { item.truncated = true; return; }
      if (stat.isSymbolicLink()) {
        item.skippedReparsePoints += 1;
        return;
      }
      snapshot.push(JSON.stringify([entryPath, stat.dev, stat.ino, stat.nlink, stat.size, stat.mtimeNs].map(String)));
      const mtimeMs = Number(stat.mtimeMs);
      if (mtimeMs > item.lastWriteTimeMs) item.lastWriteTimeMs = mtimeMs;
      if (stat.isDirectory()) {
        item.isDirectory = true;
        const directory = await opendir(entryPath).catch(() => null);
        if (!directory) { item.truncated = true; return; }
        for await (const child of directory) {
          if (patterns.some((pattern) => wildcardMatch(child.name.toLowerCase(), pattern))) {
            item.skippedProtected += 1;
            continue;
          }
          await walk(path.join(entryPath, child.name), depth + 1);
          if (item.truncated) break;
        }
        return;
      }
      item.size += Number(stat.size);
      item.logicalBytes += Number(stat.size);
      item.fileCount += 1;
      const key = `${stat.dev}:${stat.ino}`;
      const link = links.get(key) ?? { size: Number(stat.size), count: 0, nlink: Number(stat.nlink) };
      link.count += 1;
      links.set(key, link);
    };
    await walk(target, 0);
    for (const link of links.values()) {
      if (link.count >= link.nlink) item.reclaimableBytes += link.size;
      else item.externalLinkBytes += link.size;
    }
    item.uniqueFiles = links.size;
    item.fingerprint = createHash('sha256').update(snapshot.sort().join('\n')).digest('hex');
    const rootStat = await lstat(target, { bigint: true }).catch(() => null);
    item.rootIsReparse = rootStat?.isSymbolicLink() === true;
    if (rootStat && !item.rootIsReparse) {
      item.identity = {
        volumeSerial: Number(rootStat.dev),
        fileIndexHigh: Number(rootStat.ino >> 32n),
        fileIndexLow: Number(rootStat.ino & 0xffffffffn),
        numberOfLinks: Number(rootStat.nlink),
      };
      item.isDirectory = rootStat.isDirectory();
    }
    results.push(item);
  }
  return results;
}

export function sameIdentity(left, right) {
  if (!left || !right) return false;
  return Number(left.volumeSerial) === Number(right.volumeSerial)
    && Number(left.fileIndexHigh) === Number(right.fileIndexHigh)
    && Number(left.fileIndexLow) === Number(right.fileIndexLow);
}

/**
 * 句柄约束的自底向上删除：先验证根身份与祖先链，再逐叶复核句柄身份。
 */
export async function deleteItem(options = {}) {
  const target = typeof options.path === 'string' ? options.path : '';
  if (!target) throw new Error('deleteItem 需要 path。');
  if (process.platform !== 'win32') {
    return { ok: false, reason: 'win32-required' };
  }
  if (typeof options.fingerprint !== 'string') return { ok: false, reason: 'missing-snapshot' };
  const payload = [
    'op=delete',
    `path=${encodePath(target)}`,
    `fingerprint=${options.fingerprint}`,
    `protected=${(options.protectedPatterns ?? PROTECTED_NAME_PATTERNS).join('|')}`,
    `maxEntries=${Number.isInteger(options.maxEntries) ? options.maxEntries : 50000}`,
    `maxDepth=${Number.isInteger(options.maxDepth) ? options.maxDepth : 48}`,
  ].join('\n');
  return runJson(payload, {
    timeoutMs: options.timeoutMs,
    signal: resolveSignal(options),
  });
}

export function pathHash(targetPath) {
  return createHash('sha256').update(targetPath).digest('hex');
}
