!macro _grantRxPattern tag pattern
  IfFileExists "${pattern}" 0 _skip_acl_${tag}
    nsExec::ExecToStack 'icacls "${pattern}" /grant "*S-1-15-2-1:(RX)" /C'
    Pop $0
    Pop $1
    StrCmp $0 "0" +2
      DetailPrint "Warning: icacls on ${pattern} exited with code $0"
  _skip_acl_${tag}:
!macroend

!macro _grantRxTree tag dirPath
  IfFileExists "${dirPath}\*.*" 0 _skip_acl_tree_${tag}
    nsExec::ExecToStack 'icacls "${dirPath}" /grant "*S-1-15-2-1:(OI)(CI)(RX)" /T /C'
    Pop $0
    Pop $1
    StrCmp $0 "0" +2
      DetailPrint "Warning: icacls on ${dirPath} exited with code $0"
  _skip_acl_tree_${tag}:
!macroend

; 交互安装向导页：把 m90 命令行目录加入当前用户 PATH（默认勾选）。
; /S 静默安装与覆装升级不会显示该页，customInstall 会把空值按「加入」处理。
; 该宏只在 electron-builder 的 assistedInstaller.nsh 里被 !insertmacro 插入；
; 独立 makensis 测试脚本不插入它，因此这里的 nsDialogs / MUI 引用不会被编译。
!ifndef BUILD_UNINSTALLER
  Var JsllM90PathState
!endif

!macro customPageAfterChangeDir
  !include LogicLib.nsh
  !include nsDialogs.nsh
  Var JsllM90PathCheckbox
  Var JsllM90PathDialog

  Page custom _jsllM90PathPageCreate _jsllM90PathPageLeave

  Function _jsllM90PathPageCreate
    !ifmacrodef MUI_HEADER_TEXT
      !insertmacro MUI_HEADER_TEXT "m90 命令行" "选择是否把 m90 加入当前用户的 PATH。"
    !endif
    nsDialogs::Create 1018
    Pop $JsllM90PathDialog
    ${If} $JsllM90PathDialog == error
      Abort
    ${EndIf}
    ${NSD_CreateLabel} 0 0 100% 32u "安装向导可以把 m90 命令行加入当前用户的 PATH，之后在任意终端直接输入 m90 即可使用。$\r$\n不需要时可以取消勾选，随时可在安装目录手动添加。"
    Pop $0
    ${NSD_CreateCheckbox} 0 48u 100% 12u "安装 m90 命令行并加入用户 PATH（推荐）"
    Pop $JsllM90PathCheckbox
    StrCmp $JsllM90PathState "0" _jsll_m90_page_unchecked
      ${NSD_Check} $JsllM90PathCheckbox
      Goto _jsll_m90_page_shown
    _jsll_m90_page_unchecked:
      ${NSD_Uncheck} $JsllM90PathCheckbox
    _jsll_m90_page_shown:
    nsDialogs::Show
  FunctionEnd

  Function _jsllM90PathPageLeave
    ${NSD_GetState} $JsllM90PathCheckbox $0
    StrCmp $0 ${BST_CHECKED} 0 _jsll_m90_page_off
      StrCpy $JsllM90PathState "1"
      Goto _jsll_m90_page_done
    _jsll_m90_page_off:
      StrCpy $JsllM90PathState "0"
    _jsll_m90_page_done:
  FunctionEnd
!macroend

; 用户 PATH 增删脚本。NSIS 的 ReadRegStr/WriteRegStr 只有 1024 字符缓冲，且会展开
; %USERPROFILE% 等变量；必须由 PowerShell 以 RegistryValueOptions.DoNotExpandEnvironmentNames
; 读取原始 REG_EXPAND_SZ，再以 RegistryValueKind.ExpandString 写回，避免长 PATH 截断与
; 环境变量占位符被固化。隔离安装器测试使用独立注册表键。
!ifndef JSLL_PATH_REGISTRY_KEY
  !define JSLL_PATH_REGISTRY_KEY "Environment"
!endif
!macro _writePathScript
  InitPluginsDir
  FileOpen $R7 "$PLUGINSDIR\jsll-path.ps1" w
  FileWrite $R7 `param([ValidateSet('add','remove')][string]$$Mode)$\n`
  FileWrite $R7 `$$ErrorActionPreference = 'Stop'$\n`
  FileWrite $R7 `$$dir = $$env:JSLL_PATH_DIR$\n`
  FileWrite $R7 `if ([string]::IsNullOrWhiteSpace($$dir)) { exit 2 }$\n`
  FileWrite $R7 `$$target = $$dir.Trim().TrimEnd([char]92)$\n`
  FileWrite $R7 `if ($$target.Length -eq 0) { exit 2 }$\n`
  FileWrite $R7 `$$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${JSLL_PATH_REGISTRY_KEY}', $$true)$\n`
  FileWrite $R7 `if ($$null -eq $$key) { exit 3 }$\n`
  FileWrite $R7 `try {$\n`
  FileWrite $R7 `  $$raw = [string]$$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)$\n`
  FileWrite $R7 `  $$exists = $$false$\n`
  FileWrite $R7 `  foreach ($$segment in ($$raw -split ';')) {$\n`
  FileWrite $R7 `    $$item = $$segment.Trim()$\n`
  FileWrite $R7 `    if ($$item.Length -eq 0) { continue }$\n`
  FileWrite $R7 `    if ($$item.TrimEnd([char]92) -ieq $$target) { $$exists = $$true; break }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  if ($$Mode -eq 'add') {$\n`
  FileWrite $R7 `    if ($$exists) { exit 0 }$\n`
  FileWrite $R7 `    if ($$raw.Length -eq 0) { $$newValue = $$target } else { $$newValue = $$raw + ';' + $$target }$\n`
  FileWrite $R7 `  } else {$\n`
  FileWrite $R7 `    if (-not $$exists) { exit 0 }$\n`
  FileWrite $R7 `    $$kept = New-Object System.Collections.Generic.List[string]$\n`
  FileWrite $R7 `    foreach ($$segment in ($$raw -split ';')) {$\n`
  FileWrite $R7 `      $$item = $$segment.Trim()$\n`
  FileWrite $R7 `      if ($$item.TrimEnd([char]92) -ieq $$target) { continue }$\n`
  FileWrite $R7 `      [void]$$kept.Add($$segment)$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    $$newValue = [string]::Join(';', $$kept.ToArray())$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  if ($$newValue.Length -eq 0) { $$key.DeleteValue('Path', $$false) }$\n`
  FileWrite $R7 `  else { $$key.SetValue('Path', $$newValue, [Microsoft.Win32.RegistryValueKind]::ExpandString) }$\n`
  FileWrite $R7 `} finally {$\n`
  FileWrite $R7 `  $$key.Close()$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `try {$\n`
  FileWrite $R7 `  $$signature = '[DllImport(' + [char]34 + 'user32.dll' + [char]34 + ', SetLastError = $$true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'$\n`
  FileWrite $R7 `  $$types = @(Add-Type -MemberDefinition $$signature -Name 'JsllPathBroadcast' -Namespace 'Jsll' -PassThru)$\n`
  FileWrite $R7 `  $$broadcast = $$types[0]$\n`
  FileWrite $R7 `  $$result = [UIntPtr]::Zero$\n`
  FileWrite $R7 `  [void]$$broadcast::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$$result)$\n`
  FileWrite $R7 `} catch {}$\n`
  FileWrite $R7 `exit 0$\n`
  FileClose $R7
!macroend

!macro customInstall
  nsExec::ExecToStack 'icacls "$INSTDIR" /grant "*S-1-15-2-1:(RX)" /C'
  Pop $0
  Pop $1
  StrCmp $0 "0" +2
    DetailPrint "Warning: icacls on root $INSTDIR exited with code $0"
  !insertmacro _grantRxPattern "exe" "$INSTDIR\*.exe"
  !insertmacro _grantRxPattern "dll" "$INSTDIR\*.dll"
  !insertmacro _grantRxPattern "pak" "$INSTDIR\*.pak"
  !insertmacro _grantRxPattern "bin" "$INSTDIR\*.bin"
  !insertmacro _grantRxPattern "icu" "$INSTDIR\icudtl.dat"
  !insertmacro _grantRxTree "resources" "$INSTDIR\resources"
  !insertmacro _grantRxTree "locales" "$INSTDIR\locales"
  ; 交互安装页会把「是否加入 PATH」写入 $JsllM90PathState；/S 静默安装与覆装升级
  ; 没有该页面，空值按默认勾选处理。取消勾选时完全跳过 PATH 写入。
  StrCmp $JsllM90PathState "" 0 jsll_m90_path_decided
    StrCpy $JsllM90PathState "1"
  jsll_m90_path_decided:
  StrCmp $JsllM90PathState "0" jsll_m90_path_skipped
  ; 将安装目录幂等追加到用户 PATH（HKCU\Environment\Path），保留 %USERPROFILE% 等原始变量
  !insertmacro _writePathScript
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_PATH_DIR", t "$INSTDIR")'
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\jsll-path.ps1" -Mode add'
  Pop $0
  Pop $1
  StrCmp $0 "0" +2
    DetailPrint "Warning: user PATH update exited with code $0"
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_PATH_DIR", i 0)'
  jsll_m90_path_skipped:
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro _writeUninstallGuardScript
  InitPluginsDir
  FileOpen $R7 "$PLUGINSDIR\jsll-uninstall-guard.ps1" w
  ; === BEGIN UNINSTALL_CLEANUP_GUARD_PS1 ===
  FileWrite $R7 `# Jiushililu Uninstall Cleanup Guard (S08 + S09)$\n`
  FileWrite $R7 `# Strict v3 .appdata-marker empirical ownership verification (ownedSubdirs +$\n`
  FileWrite $R7 `# ownedFiles intersection), Win32 handle-bound directory identity binding$\n`
  FileWrite $R7 `# (check -> clean), full-ancestor and nested ReparsePoint rejection, and$\n`
  FileWrite $R7 `# handle-verified non-recursive bottom-up cleanup (pure Win32 handle disposition).$\n`
  FileWrite $R7 `param($\n`
  FileWrite $R7 `  [ValidateSet('check', 'clean')]$\n`
  FileWrite $R7 `  [string]$$Mode = $$(if ($$env:JSLL_UNINST_MODE) { $$env:JSLL_UNINST_MODE } else { 'check' }),$\n`
  FileWrite $R7 `  [string]$$TargetDir = $$env:JSLL_UNINST_DIR,$\n`
  FileWrite $R7 `  [string]$$ExpectedId = $$env:JSLL_UNINST_EXPECTED_ID,$\n`
  FileWrite $R7 `  [string]$$SnapshotFile = $$env:JSLL_UNINST_SNAPSHOT_FILE$\n`
  FileWrite $R7 `)$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `$$ErrorActionPreference = 'Stop'$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `$$EXPECTED_APP_ID = 'com.jiushililu.desktop'$\n`
  FileWrite $R7 `$$ALLOWED_SUBDIRS = @($\n`
  FileWrite $R7 `  'storage',$\n`
  FileWrite $R7 `  'credentials',$\n`
  FileWrite $R7 `  'config',$\n`
  FileWrite $R7 `  'logs',$\n`
  FileWrite $R7 `  'plugins',$\n`
  FileWrite $R7 `  'plugin-data',$\n`
  FileWrite $R7 `  'electron-userdata',$\n`
  FileWrite $R7 `  'default-workspace',$\n`
  FileWrite $R7 `  'schedules',$\n`
  FileWrite $R7 `  'mcp',$\n`
  FileWrite $R7 `  'hooks',$\n`
  FileWrite $R7 `  'skills',$\n`
  FileWrite $R7 `  'commands',$\n`
  FileWrite $R7 `  'agents',$\n`
  FileWrite $R7 `  'updates',$\n`
  FileWrite $R7 `  'memory',$\n`
  FileWrite $R7 `  'tmp',$\n`
  FileWrite $R7 `  'cache',$\n`
  FileWrite $R7 `  '.runtime-writer-leases'$\n`
  FileWrite $R7 `)$\n`
  FileWrite $R7 `$$ALLOWED_ROOT_FILES = @($\n`
  FileWrite $R7 `  '.appdata-marker',$\n`
  FileWrite $R7 `  '.migration.lock',$\n`
  FileWrite $R7 `  '.migration.lock.mutex',$\n`
  FileWrite $R7 `  '.migration.committed',$\n`
  FileWrite $R7 `  '.jiushililu-test-dir',$\n`
  FileWrite $R7 `  '.test-local-config.json',$\n`
  FileWrite $R7 `  'personal-schedules.json',$\n`
  FileWrite $R7 `  'local-config.json',$\n`
  FileWrite $R7 `  'config.json',$\n`
  FileWrite $R7 `  'settings.json',$\n`
  FileWrite $R7 `  'window-state.json'$\n`
  FileWrite $R7 `)$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `$$Win32GuardSource = @'$\n`
  FileWrite $R7 `using System;$\n`
  FileWrite $R7 `using System.IO;$\n`
  FileWrite $R7 `using System.Runtime.InteropServices;$\n`
  FileWrite $R7 `using System.Text;$\n`
  FileWrite $R7 `using Microsoft.Win32.SafeHandles;$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `public sealed class JsllWin32Identity$\n`
  FileWrite $R7 `{$\n`
  FileWrite $R7 `  public bool Exists;$\n`
  FileWrite $R7 `  public bool Opened;$\n`
  FileWrite $R7 `  public bool IsDirectory;$\n`
  FileWrite $R7 `  public bool IsReparsePoint;$\n`
  FileWrite $R7 `  public string IdentityKey;$\n`
  FileWrite $R7 `  public string FinalPath;$\n`
  FileWrite $R7 `  public int Win32Error;$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `public sealed class JsllPinnedHandle : IDisposable$\n`
  FileWrite $R7 `{$\n`
  FileWrite $R7 `  private SafeFileHandle _handle;$\n`
  FileWrite $R7 `  public bool Exists;$\n`
  FileWrite $R7 `  public bool Opened;$\n`
  FileWrite $R7 `  public bool Pinned;$\n`
  FileWrite $R7 `  public bool IsDirectory;$\n`
  FileWrite $R7 `  public bool IsReparsePoint;$\n`
  FileWrite $R7 `  public uint FileAttributes;$\n`
  FileWrite $R7 `  public string IdentityKey;$\n`
  FileWrite $R7 `  public string FinalPath;$\n`
  FileWrite $R7 `  public int Win32Error;$\n`
  FileWrite $R7 `  public string RejectReason;$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public JsllPinnedHandle()$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    IdentityKey = string.Empty;$\n`
  FileWrite $R7 `    FinalPath = string.Empty;$\n`
  FileWrite $R7 `    RejectReason = string.Empty;$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public SafeFileHandle Handle$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    get { return _handle; }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public bool HasLiveHandle$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    get { return _handle != null && !_handle.IsInvalid && !_handle.IsClosed; }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  internal void AttachHandle(SafeFileHandle handle)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    _handle = handle;$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public void Dispose()$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    if (_handle != null)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      _handle.Dispose();$\n`
  FileWrite $R7 `      _handle = null;$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `public sealed class JsllPinnedFileReadResult$\n`
  FileWrite $R7 `{$\n`
  FileWrite $R7 `  public bool Exists;$\n`
  FileWrite $R7 `  public bool Opened;$\n`
  FileWrite $R7 `  public bool Ok;$\n`
  FileWrite $R7 `  public bool IsDirectory;$\n`
  FileWrite $R7 `  public bool IsReparsePoint;$\n`
  FileWrite $R7 `  public string IdentityKey;$\n`
  FileWrite $R7 `  public string FinalPath;$\n`
  FileWrite $R7 `  public string Content;$\n`
  FileWrite $R7 `  public string Error;$\n`
  FileWrite $R7 `  public int Win32Error;$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public JsllPinnedFileReadResult()$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    IdentityKey = string.Empty;$\n`
  FileWrite $R7 `    FinalPath = string.Empty;$\n`
  FileWrite $R7 `    Content = string.Empty;$\n`
  FileWrite $R7 `    Error = string.Empty;$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `public static class JsllWin32Guard$\n`
  FileWrite $R7 `{$\n`
  FileWrite $R7 `  private const uint FILE_READ_DATA = 0x00000001u;$\n`
  FileWrite $R7 `  private const uint FILE_READ_ATTRIBUTES = 0x00000080u;$\n`
  FileWrite $R7 `  private const uint FILE_WRITE_ATTRIBUTES = 0x00000100u;$\n`
  FileWrite $R7 `  private const uint DELETE = 0x00010000u;$\n`
  FileWrite $R7 `  private const uint SYNCHRONIZE = 0x00100000u;$\n`
  FileWrite $R7 `  private const uint FILE_SHARE_READ = 0x00000001u;$\n`
  FileWrite $R7 `  private const uint FILE_SHARE_WRITE = 0x00000002u;$\n`
  FileWrite $R7 `  private const uint FILE_SHARE_ALL = 0x00000007u;$\n`
  FileWrite $R7 `  private const uint OPEN_EXISTING = 3u;$\n`
  FileWrite $R7 `  private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000u;$\n`
  FileWrite $R7 `  private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000u;$\n`
  FileWrite $R7 `  private const uint OPEN_FLAGS = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT;$\n`
  FileWrite $R7 `  private const uint ATTR_READONLY = 0x00000001u;$\n`
  FileWrite $R7 `  private const uint ATTR_DIRECTORY = 0x00000010u;$\n`
  FileWrite $R7 `  private const uint ATTR_NORMAL = 0x00000080u;$\n`
  FileWrite $R7 `  private const uint ATTR_REPARSE_POINT = 0x00000400u;$\n`
  FileWrite $R7 `  private const int ERROR_FILE_NOT_FOUND = 2;$\n`
  FileWrite $R7 `  private const int ERROR_PATH_NOT_FOUND = 3;$\n`
  FileWrite $R7 `  private const int ERROR_ACCESS_DENIED = 5;$\n`
  FileWrite $R7 `  private const int ERROR_DIR_NOT_EMPTY = 145;$\n`
  FileWrite $R7 `  private const int MAX_MARKER_BYTES = 4 * 1024 * 1024;$\n`
  FileWrite $R7 `  private const uint MOVEFILE_REPLACE_EXISTING = 0x00000001u;$\n`
  FileWrite $R7 `  private const uint MOVEFILE_WRITE_THROUGH = 0x00000008u;$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  [StructLayout(LayoutKind.Sequential)]$\n`
  FileWrite $R7 `  private struct BY_HANDLE_FILE_INFORMATION$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    public uint FileAttributes;$\n`
  FileWrite $R7 `    public uint CreationTimeLow;$\n`
  FileWrite $R7 `    public uint CreationTimeHigh;$\n`
  FileWrite $R7 `    public uint LastAccessTimeLow;$\n`
  FileWrite $R7 `    public uint LastAccessTimeHigh;$\n`
  FileWrite $R7 `    public uint LastWriteTimeLow;$\n`
  FileWrite $R7 `    public uint LastWriteTimeHigh;$\n`
  FileWrite $R7 `    public uint VolumeSerialNumber;$\n`
  FileWrite $R7 `    public uint FileSizeHigh;$\n`
  FileWrite $R7 `    public uint FileSizeLow;$\n`
  FileWrite $R7 `    public uint NumberOfLinks;$\n`
  FileWrite $R7 `    public uint FileIndexHigh;$\n`
  FileWrite $R7 `    public uint FileIndexLow;$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  [StructLayout(LayoutKind.Sequential)]$\n`
  FileWrite $R7 `  private struct FILE_BASIC_INFO$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    public long CreationTime;$\n`
  FileWrite $R7 `    public long LastAccessTime;$\n`
  FileWrite $R7 `    public long LastWriteTime;$\n`
  FileWrite $R7 `    public long ChangeTime;$\n`
  FileWrite $R7 `    public uint FileAttributes;$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  [StructLayout(LayoutKind.Sequential)]$\n`
  FileWrite $R7 `  private struct FILE_DISPOSITION_INFO$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    [MarshalAs(UnmanagedType.U1)]$\n`
  FileWrite $R7 `    public bool DeleteFile;$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]$\n`
  FileWrite $R7 `  private static extern SafeFileHandle CreateFileW($\n`
  FileWrite $R7 `    string lpFileName,$\n`
  FileWrite $R7 `    uint dwDesiredAccess,$\n`
  FileWrite $R7 `    uint dwShareMode,$\n`
  FileWrite $R7 `    IntPtr lpSecurityAttributes,$\n`
  FileWrite $R7 `    uint dwCreationDisposition,$\n`
  FileWrite $R7 `    uint dwFlagsAndAttributes,$\n`
  FileWrite $R7 `    IntPtr hTemplateFile$\n`
  FileWrite $R7 `  );$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  [DllImport("kernel32.dll", SetLastError = true)]$\n`
  FileWrite $R7 `  private static extern bool GetFileInformationByHandle($\n`
  FileWrite $R7 `    SafeFileHandle hFile,$\n`
  FileWrite $R7 `    out BY_HANDLE_FILE_INFORMATION lpFileInformation$\n`
  FileWrite $R7 `  );$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, SetLastError = true)]$\n`
  FileWrite $R7 `  private static extern uint GetFinalPathNameByHandleW($\n`
  FileWrite $R7 `    SafeFileHandle hFile,$\n`
  FileWrite $R7 `    StringBuilder lpszFilePath,$\n`
  FileWrite $R7 `    uint cchFilePath,$\n`
  FileWrite $R7 `    uint dwFlags$\n`
  FileWrite $R7 `  );$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  [DllImport("kernel32.dll", SetLastError = true)]$\n`
  FileWrite $R7 `  private static extern bool ReadFile($\n`
  FileWrite $R7 `    SafeFileHandle hFile,$\n`
  FileWrite $R7 `    byte[] lpBuffer,$\n`
  FileWrite $R7 `    uint nNumberOfBytesToRead,$\n`
  FileWrite $R7 `    out uint lpNumberOfBytesRead,$\n`
  FileWrite $R7 `    IntPtr lpOverlapped$\n`
  FileWrite $R7 `  );$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]$\n`
  FileWrite $R7 `  private static extern bool SetFileBasicInfoByHandle($\n`
  FileWrite $R7 `    SafeFileHandle hFile,$\n`
  FileWrite $R7 `    int fileInformationClass,$\n`
  FileWrite $R7 `    ref FILE_BASIC_INFO lpFileInformation,$\n`
  FileWrite $R7 `    uint dwBufferSize$\n`
  FileWrite $R7 `  );$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  [DllImport("kernel32.dll", EntryPoint = "SetFileInformationByHandle", SetLastError = true)]$\n`
  FileWrite $R7 `  private static extern bool SetFileDispositionInfoByHandle($\n`
  FileWrite $R7 `    SafeFileHandle hFile,$\n`
  FileWrite $R7 `    int fileInformationClass,$\n`
  FileWrite $R7 `    ref FILE_DISPOSITION_INFO lpFileInformation,$\n`
  FileWrite $R7 `    uint dwBufferSize$\n`
  FileWrite $R7 `  );$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  [DllImport("kernel32.dll", EntryPoint = "MoveFileExW", CharSet = CharSet.Unicode, SetLastError = true)]$\n`
  FileWrite $R7 `  private static extern bool MoveFileExW($\n`
  FileWrite $R7 `    string lpExistingFileName,$\n`
  FileWrite $R7 `    string lpNewFileName,$\n`
  FileWrite $R7 `    uint dwFlags$\n`
  FileWrite $R7 `  );$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  private static string ToExtendedPath(string path)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    if (string.IsNullOrEmpty(path)) return path;$\n`
  FileWrite $R7 `    if (path.StartsWith("\\\\?\\", StringComparison.Ordinal)) return path;$\n`
  FileWrite $R7 `    if (path.Length >= 3 && char.IsLetter(path[0]) && path[1] == ':' && path[2] == '\\')$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "\\\\?\\" + path;$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    return path;$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  private static string NormalizeFinalPath(string raw)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    if (string.IsNullOrEmpty(raw)) return string.Empty;$\n`
  FileWrite $R7 `    string p = raw;$\n`
  FileWrite $R7 `    if (p.Length >= 6 && p.StartsWith("\\\\?\\", StringComparison.Ordinal) && char.IsLetter(p[4]) && p[5] == ':')$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      p = p.Substring(4);$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if (p.Length > 3)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      p = p.TrimEnd('\\');$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    return p;$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  private static string ReadFinalPath(SafeFileHandle handle)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    StringBuilder sb = new StringBuilder(512);$\n`
  FileWrite $R7 `    uint len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0u);$\n`
  FileWrite $R7 `    if (len == 0u) return string.Empty;$\n`
  FileWrite $R7 `    if (len >= (uint)sb.Capacity)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      sb = new StringBuilder((int)len + 2);$\n`
  FileWrite $R7 `      len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0u);$\n`
  FileWrite $R7 `      if (len == 0u || len >= (uint)sb.Capacity) return string.Empty;$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    return NormalizeFinalPath(sb.ToString(0, (int)len));$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  private static string FormatIdentityKey(BY_HANDLE_FILE_INFORMATION info)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    return string.Format($\n`
  FileWrite $R7 `      "{0:X8}-{1:X8}-{2:X8}",$\n`
  FileWrite $R7 `      info.VolumeSerialNumber,$\n`
  FileWrite $R7 `      info.FileIndexHigh,$\n`
  FileWrite $R7 `      info.FileIndexLow$\n`
  FileWrite $R7 `    );$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public static bool IsUnderRootFinalPath(string childFinalPath, string rootFinalPath)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    if (string.IsNullOrEmpty(childFinalPath) || string.IsNullOrEmpty(rootFinalPath)) return false;$\n`
  FileWrite $R7 `    string rootNorm = NormalizeFinalPath(rootFinalPath);$\n`
  FileWrite $R7 `    string childNorm = NormalizeFinalPath(childFinalPath);$\n`
  FileWrite $R7 `    string prefix = rootNorm.EndsWith("\\", StringComparison.Ordinal) ? rootNorm : (rootNorm + "\\");$\n`
  FileWrite $R7 `    return childNorm.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public static bool IsDirectChildFinalPath(string childFinalPath, string parentFinalPath)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    if (!IsUnderRootFinalPath(childFinalPath, parentFinalPath)) return false;$\n`
  FileWrite $R7 `    string parentNorm = NormalizeFinalPath(parentFinalPath);$\n`
  FileWrite $R7 `    string childNorm = NormalizeFinalPath(childFinalPath);$\n`
  FileWrite $R7 `    string childParent = Path.GetDirectoryName(childNorm);$\n`
  FileWrite $R7 `    if (string.IsNullOrEmpty(childParent)) return false;$\n`
  FileWrite $R7 `    return string.Equals(NormalizeFinalPath(childParent), parentNorm, StringComparison.OrdinalIgnoreCase);$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public static JsllWin32Identity GetIdentity(string path)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    JsllWin32Identity result = new JsllWin32Identity();$\n`
  FileWrite $R7 `    result.IdentityKey = string.Empty;$\n`
  FileWrite $R7 `    result.FinalPath = string.Empty;$\n`
  FileWrite $R7 `    SafeFileHandle handle = CreateFileW($\n`
  FileWrite $R7 `      ToExtendedPath(path),$\n`
  FileWrite $R7 `      FILE_READ_ATTRIBUTES,$\n`
  FileWrite $R7 `      FILE_SHARE_ALL,$\n`
  FileWrite $R7 `      IntPtr.Zero,$\n`
  FileWrite $R7 `      OPEN_EXISTING,$\n`
  FileWrite $R7 `      OPEN_FLAGS,$\n`
  FileWrite $R7 `      IntPtr.Zero$\n`
  FileWrite $R7 `    );$\n`
  FileWrite $R7 `    if (handle.IsInvalid)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      int err = Marshal.GetLastWin32Error();$\n`
  FileWrite $R7 `      result.Win32Error = err;$\n`
  FileWrite $R7 `      result.Exists = (err != ERROR_FILE_NOT_FOUND && err != ERROR_PATH_NOT_FOUND);$\n`
  FileWrite $R7 `      result.Opened = false;$\n`
  FileWrite $R7 `      return result;$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    using (handle)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      result.Exists = true;$\n`
  FileWrite $R7 `      BY_HANDLE_FILE_INFORMATION info;$\n`
  FileWrite $R7 `      if (!GetFileInformationByHandle(handle, out info))$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        result.Opened = false;$\n`
  FileWrite $R7 `        result.Win32Error = Marshal.GetLastWin32Error();$\n`
  FileWrite $R7 `        return result;$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      result.Opened = true;$\n`
  FileWrite $R7 `      result.IsDirectory = (info.FileAttributes & ATTR_DIRECTORY) != 0u;$\n`
  FileWrite $R7 `      result.IsReparsePoint = (info.FileAttributes & ATTR_REPARSE_POINT) != 0u;$\n`
  FileWrite $R7 `      result.IdentityKey = FormatIdentityKey(info);$\n`
  FileWrite $R7 `      result.FinalPath = ReadFinalPath(handle);$\n`
  FileWrite $R7 `      return result;$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  private static JsllPinnedHandle OpenPinnedInternal(string path, uint desiredAccess, uint flags, bool expectDirectory)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    JsllPinnedHandle result = new JsllPinnedHandle();$\n`
  FileWrite $R7 `    SafeFileHandle handle = CreateFileW($\n`
  FileWrite $R7 `      ToExtendedPath(path),$\n`
  FileWrite $R7 `      desiredAccess,$\n`
  FileWrite $R7 `      FILE_SHARE_READ | FILE_SHARE_WRITE,$\n`
  FileWrite $R7 `      IntPtr.Zero,$\n`
  FileWrite $R7 `      OPEN_EXISTING,$\n`
  FileWrite $R7 `      flags,$\n`
  FileWrite $R7 `      IntPtr.Zero$\n`
  FileWrite $R7 `    );$\n`
  FileWrite $R7 `    if (handle.IsInvalid)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      int err = Marshal.GetLastWin32Error();$\n`
  FileWrite $R7 `      result.Win32Error = err;$\n`
  FileWrite $R7 `      result.Exists = (err != ERROR_FILE_NOT_FOUND && err != ERROR_PATH_NOT_FOUND);$\n`
  FileWrite $R7 `      result.Opened = false;$\n`
  FileWrite $R7 `      result.Pinned = false;$\n`
  FileWrite $R7 `      result.RejectReason = result.Exists ? ("OPEN_FAILED:" + err) : "MISSING";$\n`
  FileWrite $R7 `      return result;$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    try$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      result.Exists = true;$\n`
  FileWrite $R7 `      BY_HANDLE_FILE_INFORMATION info;$\n`
  FileWrite $R7 `      if (!GetFileInformationByHandle(handle, out info))$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        result.Opened = false;$\n`
  FileWrite $R7 `        result.Win32Error = Marshal.GetLastWin32Error();$\n`
  FileWrite $R7 `        result.RejectReason = "INFO_FAILED:" + result.Win32Error;$\n`
  FileWrite $R7 `        return result;$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      result.Opened = true;$\n`
  FileWrite $R7 `      result.FileAttributes = info.FileAttributes;$\n`
  FileWrite $R7 `      result.IsDirectory = (info.FileAttributes & ATTR_DIRECTORY) != 0u;$\n`
  FileWrite $R7 `      result.IsReparsePoint = (info.FileAttributes & ATTR_REPARSE_POINT) != 0u;$\n`
  FileWrite $R7 `      result.IdentityKey = FormatIdentityKey(info);$\n`
  FileWrite $R7 `      result.FinalPath = ReadFinalPath(handle);$\n`
  FileWrite $R7 `      if (result.IsReparsePoint)$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        result.RejectReason = "REPARSE";$\n`
  FileWrite $R7 `        return result;$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if (result.IsDirectory != expectDirectory)$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        result.RejectReason = expectDirectory ? "NOT_DIRECTORY" : "IS_DIRECTORY";$\n`
  FileWrite $R7 `        return result;$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if (string.IsNullOrEmpty(result.IdentityKey) || string.IsNullOrEmpty(result.FinalPath))$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        result.RejectReason = "IDENTITY_UNAVAILABLE";$\n`
  FileWrite $R7 `        return result;$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      result.AttachHandle(handle);$\n`
  FileWrite $R7 `      result.Pinned = true;$\n`
  FileWrite $R7 `      result.RejectReason = "OK";$\n`
  FileWrite $R7 `      return result;$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    finally$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      if (!result.Pinned)$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        handle.Dispose();$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public static JsllPinnedHandle OpenPinnedDirectory(string path)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    return OpenPinnedInternal($\n`
  FileWrite $R7 `      path,$\n`
  FileWrite $R7 `      FILE_READ_ATTRIBUTES | DELETE | SYNCHRONIZE,$\n`
  FileWrite $R7 `      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,$\n`
  FileWrite $R7 `      true$\n`
  FileWrite $R7 `    );$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public static JsllPinnedHandle OpenPinnedFile(string path)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    return OpenPinnedInternal($\n`
  FileWrite $R7 `      path,$\n`
  FileWrite $R7 `      DELETE | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES,$\n`
  FileWrite $R7 `      FILE_FLAG_OPEN_REPARSE_POINT,$\n`
  FileWrite $R7 `      false$\n`
  FileWrite $R7 `    );$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public static JsllPinnedFileReadResult ReadPinnedTextFile($\n`
  FileWrite $R7 `    string path,$\n`
  FileWrite $R7 `    string expectedParentFinalPath,$\n`
  FileWrite $R7 `    string expectedRootFinalPath$\n`
  FileWrite $R7 `  )$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    JsllPinnedFileReadResult result = new JsllPinnedFileReadResult();$\n`
  FileWrite $R7 `    SafeFileHandle handle = CreateFileW($\n`
  FileWrite $R7 `      ToExtendedPath(path),$\n`
  FileWrite $R7 `      FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,$\n`
  FileWrite $R7 `      FILE_SHARE_READ | FILE_SHARE_WRITE,$\n`
  FileWrite $R7 `      IntPtr.Zero,$\n`
  FileWrite $R7 `      OPEN_EXISTING,$\n`
  FileWrite $R7 `      FILE_FLAG_OPEN_REPARSE_POINT,$\n`
  FileWrite $R7 `      IntPtr.Zero$\n`
  FileWrite $R7 `    );$\n`
  FileWrite $R7 `    if (handle.IsInvalid)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      int err = Marshal.GetLastWin32Error();$\n`
  FileWrite $R7 `      result.Win32Error = err;$\n`
  FileWrite $R7 `      result.Exists = (err != ERROR_FILE_NOT_FOUND && err != ERROR_PATH_NOT_FOUND);$\n`
  FileWrite $R7 `      result.Opened = false;$\n`
  FileWrite $R7 `      result.Error = result.Exists ? ("OPEN_FAILED:" + err) : "MISSING";$\n`
  FileWrite $R7 `      return result;$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    using (handle)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      result.Exists = true;$\n`
  FileWrite $R7 `      BY_HANDLE_FILE_INFORMATION info;$\n`
  FileWrite $R7 `      if (!GetFileInformationByHandle(handle, out info))$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        result.Opened = false;$\n`
  FileWrite $R7 `        result.Win32Error = Marshal.GetLastWin32Error();$\n`
  FileWrite $R7 `        result.Error = "INFO_FAILED:" + result.Win32Error;$\n`
  FileWrite $R7 `        return result;$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      result.Opened = true;$\n`
  FileWrite $R7 `      result.IsDirectory = (info.FileAttributes & ATTR_DIRECTORY) != 0u;$\n`
  FileWrite $R7 `      result.IsReparsePoint = (info.FileAttributes & ATTR_REPARSE_POINT) != 0u;$\n`
  FileWrite $R7 `      result.IdentityKey = FormatIdentityKey(info);$\n`
  FileWrite $R7 `      result.FinalPath = ReadFinalPath(handle);$\n`
  FileWrite $R7 `      if (result.IsDirectory)$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        result.Error = "IS_DIRECTORY";$\n`
  FileWrite $R7 `        return result;$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if (result.IsReparsePoint)$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        result.Error = "REPARSE";$\n`
  FileWrite $R7 `        return result;$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if (!IsDirectChildFinalPath(result.FinalPath, expectedParentFinalPath) ||$\n`
  FileWrite $R7 `          !IsUnderRootFinalPath(result.FinalPath, expectedRootFinalPath))$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        result.Error = "PATH_ESCAPE";$\n`
  FileWrite $R7 `        return result;$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      using (MemoryStream ms = new MemoryStream())$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        byte[] buffer = new byte[8192];$\n`
  FileWrite $R7 `        uint bytesRead;$\n`
  FileWrite $R7 `        while (ReadFile(handle, buffer, (uint)buffer.Length, out bytesRead, IntPtr.Zero) && bytesRead > 0u)$\n`
  FileWrite $R7 `        {$\n`
  FileWrite $R7 `          if (ms.Length + bytesRead > MAX_MARKER_BYTES)$\n`
  FileWrite $R7 `          {$\n`
  FileWrite $R7 `            result.Error = "FILE_TOO_LARGE";$\n`
  FileWrite $R7 `            return result;$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `          ms.Write(buffer, 0, (int)bytesRead);$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        byte[] rawBytes = ms.ToArray();$\n`
  FileWrite $R7 `        int offset = 0;$\n`
  FileWrite $R7 `        if (rawBytes.Length >= 3 && rawBytes[0] == 0xEF && rawBytes[1] == 0xBB && rawBytes[2] == 0xBF)$\n`
  FileWrite $R7 `        {$\n`
  FileWrite $R7 `          offset = 3;$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        result.Content = new UTF8Encoding(false, true).GetString(rawBytes, offset, rawBytes.Length - offset);$\n`
  FileWrite $R7 `        result.Ok = true;$\n`
  FileWrite $R7 `        return result;$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  private static string ReverifyPinnedHandle($\n`
  FileWrite $R7 `    JsllPinnedHandle pin,$\n`
  FileWrite $R7 `    bool expectDirectory,$\n`
  FileWrite $R7 `    string expectedIdentityKey,$\n`
  FileWrite $R7 `    out string liveFinalPath$\n`
  FileWrite $R7 `  )$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    liveFinalPath = string.Empty;$\n`
  FileWrite $R7 `    if (pin == null || !pin.Pinned || !pin.HasLiveHandle)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "INVALID_HANDLE";$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    BY_HANDLE_FILE_INFORMATION info;$\n`
  FileWrite $R7 `    if (!GetFileInformationByHandle(pin.Handle, out info))$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "INFO_FAILED:" + Marshal.GetLastWin32Error();$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if ((info.FileAttributes & ATTR_REPARSE_POINT) != 0u)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "REPARSE";$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    bool isDir = (info.FileAttributes & ATTR_DIRECTORY) != 0u;$\n`
  FileWrite $R7 `    if (isDir != expectDirectory)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "TYPE_MISMATCH";$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    string liveId = FormatIdentityKey(info);$\n`
  FileWrite $R7 `    if (!string.Equals(liveId, pin.IdentityKey, StringComparison.OrdinalIgnoreCase))$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "ID_MISMATCH";$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if (!string.IsNullOrEmpty(expectedIdentityKey) &&$\n`
  FileWrite $R7 `        !string.Equals(liveId, expectedIdentityKey, StringComparison.OrdinalIgnoreCase))$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "ID_MISMATCH";$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    liveFinalPath = ReadFinalPath(pin.Handle);$\n`
  FileWrite $R7 `    if (string.IsNullOrEmpty(liveFinalPath))$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "FINALPATH_FAILED";$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if (!string.Equals(liveFinalPath, pin.FinalPath, StringComparison.OrdinalIgnoreCase))$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "FINALPATH_CHANGED";$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    return "OK";$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public static string DeleteByHandle(SafeFileHandle handle)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    if (handle == null || handle.IsInvalid || handle.IsClosed)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "INVALID_HANDLE";$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    BY_HANDLE_FILE_INFORMATION info;$\n`
  FileWrite $R7 `    if (!GetFileInformationByHandle(handle, out info))$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "INFO_FAILED:" + Marshal.GetLastWin32Error();$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if ((info.FileAttributes & ATTR_REPARSE_POINT) != 0u)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "REPARSE";$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    bool isDir = (info.FileAttributes & ATTR_DIRECTORY) != 0u;$\n`
  FileWrite $R7 `    if ((info.FileAttributes & ATTR_READONLY) != 0u)$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      uint newAttrs = info.FileAttributes & (~ATTR_READONLY);$\n`
  FileWrite $R7 `      if (newAttrs == 0u) newAttrs = ATTR_NORMAL;$\n`
  FileWrite $R7 `      FILE_BASIC_INFO basic = new FILE_BASIC_INFO();$\n`
  FileWrite $R7 `      basic.FileAttributes = newAttrs;$\n`
  FileWrite $R7 `      uint basicSize = (uint)Marshal.SizeOf(typeof(FILE_BASIC_INFO));$\n`
  FileWrite $R7 `      if (!SetFileBasicInfoByHandle(handle, 0, ref basic, basicSize))$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        int roErr = Marshal.GetLastWin32Error();$\n`
  FileWrite $R7 `        if (!isDir || roErr != ERROR_ACCESS_DENIED)$\n`
  FileWrite $R7 `        {$\n`
  FileWrite $R7 `          return "CLEAR_RO_FAILED:" + roErr;$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO();$\n`
  FileWrite $R7 `    disp.DeleteFile = true;$\n`
  FileWrite $R7 `    uint dispSize = (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO));$\n`
  FileWrite $R7 `    if (!SetFileDispositionInfoByHandle(handle, 4, ref disp, dispSize))$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      int err = Marshal.GetLastWin32Error();$\n`
  FileWrite $R7 `      if (err == ERROR_DIR_NOT_EMPTY) return "DIR_NOT_EMPTY";$\n`
  FileWrite $R7 `      return "DELETE_FAILED:" + err;$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    return "DELETED";$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public static string DeletePinnedChild($\n`
  FileWrite $R7 `    JsllPinnedHandle childPin,$\n`
  FileWrite $R7 `    JsllPinnedHandle parentPin,$\n`
  FileWrite $R7 `    JsllPinnedHandle rootPin,$\n`
  FileWrite $R7 `    bool expectDirectory$\n`
  FileWrite $R7 `  )$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    string rootFinal;$\n`
  FileWrite $R7 `    string rootVerdict = ReverifyPinnedHandle(rootPin, true, string.Empty, out rootFinal);$\n`
  FileWrite $R7 `    if (rootVerdict != "OK") return "ROOT_" + rootVerdict;$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    string parentFinal;$\n`
  FileWrite $R7 `    string parentVerdict = ReverifyPinnedHandle(parentPin, true, string.Empty, out parentFinal);$\n`
  FileWrite $R7 `    if (parentVerdict != "OK") return "PARENT_" + parentVerdict;$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    string childFinal;$\n`
  FileWrite $R7 `    string childVerdict = ReverifyPinnedHandle(childPin, expectDirectory, string.Empty, out childFinal);$\n`
  FileWrite $R7 `    if (childVerdict != "OK") return childVerdict;$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    if (!IsDirectChildFinalPath(childFinal, parentFinal) || !IsUnderRootFinalPath(childFinal, rootFinal))$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "PATH_ESCAPE";$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if (!object.ReferenceEquals(parentPin, rootPin) && !IsUnderRootFinalPath(parentFinal, rootFinal))$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      return "PATH_ESCAPE";$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    return DeleteByHandle(childPin.Handle);$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public static string DeletePinnedRoot(JsllPinnedHandle rootPin, string expectedIdentityKey)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    string rootFinal;$\n`
  FileWrite $R7 `    string verdict = ReverifyPinnedHandle(rootPin, true, expectedIdentityKey, out rootFinal);$\n`
  FileWrite $R7 `    if (verdict != "OK") return verdict;$\n`
  FileWrite $R7 `    return DeleteByHandle(rootPin.Handle);$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  public static void WriteTextAtomically(string targetPath, string content)$\n`
  FileWrite $R7 `  {$\n`
  FileWrite $R7 `    string tmpPath = targetPath + ".tmp." + Guid.NewGuid().ToString("N").Substring(0, 8);$\n`
  FileWrite $R7 `    try$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      File.WriteAllText(tmpPath, content, new UTF8Encoding(false));$\n`
  FileWrite $R7 `      if (!MoveFileExW(ToExtendedPath(tmpPath), ToExtendedPath(targetPath), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH))$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        int err = Marshal.GetLastWin32Error();$\n`
  FileWrite $R7 `        throw new IOException("MoveFileExW failed with Win32 error " + err);$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    catch$\n`
  FileWrite $R7 `    {$\n`
  FileWrite $R7 `      try$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `        using (JsllPinnedHandle tmpPin = OpenPinnedFile(tmpPath))$\n`
  FileWrite $R7 `        {$\n`
  FileWrite $R7 `          if (tmpPin.Exists && tmpPin.Pinned)$\n`
  FileWrite $R7 `          {$\n`
  FileWrite $R7 `            DeleteByHandle(tmpPin.Handle);$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      catch$\n`
  FileWrite $R7 `      {$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      throw;$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `'@$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `if (-not ('JsllWin32Guard' -as [type])) {$\n`
  FileWrite $R7 `  Add-Type -TypeDefinition $$Win32GuardSource -ErrorAction Stop$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `function Test-ValidSingleSegment {$\n`
  FileWrite $R7 `  param([object]$$Value)$\n`
  FileWrite $R7 `  if ($$null -eq $$Value -or -not ($$Value -is [string])) { return $$false }$\n`
  FileWrite $R7 `  if ([string]::IsNullOrWhiteSpace($$Value)) { return $$false }$\n`
  FileWrite $R7 `  if ($$Value -eq '.' -or $$Value -eq '..') { return $$false }$\n`
  FileWrite $R7 `  if ($$Value.Contains('/') -or $$Value.Contains([char]92) -or $$Value.Contains(':')) { return $$false }$\n`
  FileWrite $R7 `  if ($$Value.Contains('..')) { return $$false }$\n`
  FileWrite $R7 `  return $$true$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `function Test-FinalPathUnderRoot {$\n`
  FileWrite $R7 `  param($\n`
  FileWrite $R7 `    [string]$$FinalPath,$\n`
  FileWrite $R7 `    [string]$$RootFinalPath$\n`
  FileWrite $R7 `  )$\n`
  FileWrite $R7 `  return [JsllWin32Guard]::IsUnderRootFinalPath($$FinalPath, $$RootFinalPath)$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `function Add-NormalizedPathVariants {$\n`
  FileWrite $R7 `  param($\n`
  FileWrite $R7 `    [string]$$RawPath,$\n`
  FileWrite $R7 `    [System.Collections.Generic.List[string]]$$OutList$\n`
  FileWrite $R7 `  )$\n`
  FileWrite $R7 `  if ([string]::IsNullOrWhiteSpace($$RawPath)) {$\n`
  FileWrite $R7 `    return$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  $$v = $$RawPath.Trim()$\n`
  FileWrite $R7 `  if ($$v.Length -ge 6 -and $$v.StartsWith('\\?\', [System.StringComparison]::Ordinal) -and [char]::IsLetter($$v[4]) -and $$v[5] -eq ':') {$\n`
  FileWrite $R7 `    $$v = $$v.Substring(4)$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  $$vFull = [System.IO.Path]::GetFullPath($$v)$\n`
  FileWrite $R7 `  if ($$vFull.Length -gt 3) {$\n`
  FileWrite $R7 `    $$vFull = $$vFull.TrimEnd([char]92)$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  $$null = $$OutList.Add($$vFull.ToLowerInvariant())$\n`
  FileWrite $R7 `  $$vId = [JsllWin32Guard]::GetIdentity($$vFull)$\n`
  FileWrite $R7 `  if ($$vId.Exists -and $$vId.Opened -and -not [string]::IsNullOrWhiteSpace($$vId.FinalPath)) {$\n`
  FileWrite $R7 `    $$vf = $$vId.FinalPath$\n`
  FileWrite $R7 `    if ($$vf.Length -ge 6 -and $$vf.StartsWith('\\?\', [System.StringComparison]::Ordinal) -and [char]::IsLetter($$vf[4]) -and $$vf[5] -eq ':') {$\n`
  FileWrite $R7 `      $$vf = $$vf.Substring(4)$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if ($$vf.Length -gt 3) {$\n`
  FileWrite $R7 `      $$vf = $$vf.TrimEnd([char]92)$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    $$vfLower = $$vf.ToLowerInvariant()$\n`
  FileWrite $R7 `    if (-not $$OutList.Contains($$vfLower)) {$\n`
  FileWrite $R7 `      $$null = $$OutList.Add($$vfLower)$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `function Test-ForbiddenTargetPath {$\n`
  FileWrite $R7 `  param([string]$$CandidatePath)$\n`
  FileWrite $R7 `  if ([string]::IsNullOrWhiteSpace($$CandidatePath)) {$\n`
  FileWrite $R7 `    return 'REJECT:EMPTY_TARGET'$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  $$p = $$CandidatePath.Trim()$\n`
  FileWrite $R7 `  if ($$p.Length -ge 6 -and $$p.StartsWith('\\?\', [System.StringComparison]::Ordinal) -and [char]::IsLetter($$p[4]) -and $$p[5] -eq ':') {$\n`
  FileWrite $R7 `    $$p = $$p.Substring(4)$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  $$sep = [string][char]92$\n`
  FileWrite $R7 `  if ($$p.StartsWith($$sep + $$sep, [System.StringComparison]::Ordinal)) {$\n`
  FileWrite $R7 `    return 'REJECT:UNC_PATH'$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  if ($$p -notmatch '^[A-Za-z]:[\\/]') {$\n`
  FileWrite $R7 `    return 'REJECT:NON_DRIVE_ABSOLUTE_PATH'$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  $$norm = [System.IO.Path]::GetFullPath($$p)$\n`
  FileWrite $R7 `  if ($$norm.Length -gt 3) {$\n`
  FileWrite $R7 `    $$norm = $$norm.TrimEnd([char]92)$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  if ($$norm -notmatch '^[A-Za-z]:\\.+') {$\n`
  FileWrite $R7 `    return 'REJECT:DRIVE_ROOT'$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  $$pl = $$norm.ToLowerInvariant()$\n`
  FileWrite $R7 `  $$sysVariants = New-Object System.Collections.Generic.List[string]$\n`
  FileWrite $R7 `  foreach ($$raw in @($$env:WINDIR, $$env:SystemRoot, $$env:ProgramFiles, $${env:ProgramFiles(x86)})) {$\n`
  FileWrite $R7 `    Add-NormalizedPathVariants -RawPath $$raw -OutList $$sysVariants$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  foreach ($$s in $$sysVariants) {$\n`
  FileWrite $R7 `    if ($$pl -eq $$s -or $$s.StartsWith($$pl + $$sep) -or $$pl.StartsWith($$s + $$sep)) {$\n`
  FileWrite $R7 `      return "REJECT:SYSTEM_DIR:$$norm"$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  $$userVariants = New-Object System.Collections.Generic.List[string]$\n`
  FileWrite $R7 `  foreach ($$raw in @($$env:USERPROFILE, $$env:APPDATA, $$env:LOCALAPPDATA)) {$\n`
  FileWrite $R7 `    Add-NormalizedPathVariants -RawPath $$raw -OutList $$userVariants$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  foreach ($$u in $$userVariants) {$\n`
  FileWrite $R7 `    if ($$pl -eq $$u -or $$u.StartsWith($$pl + $$sep)) {$\n`
  FileWrite $R7 `      return "REJECT:USER_ROOT:$$norm"$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  return ''$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `function Assert-AncestorsNotReparse {$\n`
  FileWrite $R7 `  param([string]$$TargetPath)$\n`
  FileWrite $R7 `  $$sep = [string][char]92$\n`
  FileWrite $R7 `  $$rootDrive = [System.IO.Path]::GetPathRoot($$TargetPath)$\n`
  FileWrite $R7 `  $$relPath = $$TargetPath.Substring($$rootDrive.Length)$\n`
  FileWrite $R7 `  $$segments = $$relPath.Split([char]92, [System.StringSplitOptions]::RemoveEmptyEntries)$\n`
  FileWrite $R7 `  $$curPath = $$rootDrive.TrimEnd([char]92)$\n`
  FileWrite $R7 `  foreach ($$seg in $$segments) {$\n`
  FileWrite $R7 `    $$curPath = $$curPath + $$sep + $$seg$\n`
  FileWrite $R7 `    $$curId = [JsllWin32Guard]::GetIdentity($$curPath)$\n`
  FileWrite $R7 `    if (-not $$curId.Exists) {$\n`
  FileWrite $R7 `      return @{ ExitCode = 20; Message = "REJECT:ANCESTOR_MISSING:$$curPath" }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if (-not $$curId.Opened) {$\n`
  FileWrite $R7 `      return @{ ExitCode = 20; Message = "REJECT:ANCESTOR_UNREADABLE:$$curPath" }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if ($$curId.IsReparsePoint) {$\n`
  FileWrite $R7 `      return @{ ExitCode = 21; Message = "REJECT:REPARSE_ANCESTOR:$$curPath" }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  return @{ ExitCode = 0; Message = '' }$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `function Read-AndValidateMarker {$\n`
  FileWrite $R7 `  param([string]$$RootFinalPath)$\n`
  FileWrite $R7 `  $$markerPath = Join-Path $$RootFinalPath '.appdata-marker'$\n`
  FileWrite $R7 `  $$markerRead = [JsllWin32Guard]::ReadPinnedTextFile($$markerPath, $$RootFinalPath, $$RootFinalPath)$\n`
  FileWrite $R7 `  if (-not $$markerRead.Exists -or -not $$markerRead.Opened -or $$markerRead.IsDirectory) {$\n`
  FileWrite $R7 `    return @{ Ok = $$false; Message = "REJECT:MARKER_MISSING:$$markerPath" }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  if ($$markerRead.IsReparsePoint -or $$markerRead.Error -eq 'REPARSE' -or $$markerRead.Error -eq 'PATH_ESCAPE') {$\n`
  FileWrite $R7 `    return @{ Ok = $$false; Message = "REJECT:MARKER_REPARSE:$$markerPath" }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  if (-not $$markerRead.Ok) {$\n`
  FileWrite $R7 `    return @{ Ok = $$false; Message = ('REJECT:MARKER_UNREADABLE:' + $$markerRead.Error) }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  $$marker = $$null$\n`
  FileWrite $R7 `  try {$\n`
  FileWrite $R7 `    $$marker = $$markerRead.Content | ConvertFrom-Json -ErrorAction Stop$\n`
  FileWrite $R7 `  } catch {$\n`
  FileWrite $R7 `    return @{ Ok = $$false; Message = 'REJECT:MARKER_INVALID_JSON' }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  if ($$null -eq $$marker) {$\n`
  FileWrite $R7 `    return @{ Ok = $$false; Message = 'REJECT:MARKER_NULL' }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  $$sv = $$marker.schemaVersion$\n`
  FileWrite $R7 `  $$svIsNum = ($$sv -is [int]) -or ($$sv -is [long]) -or ($$sv -is [double]) -or ($$sv -is [decimal])$\n`
  FileWrite $R7 `  if (-not $$svIsNum -or ([double]$$sv -lt 3) -or ([math]::Floor([double]$$sv) -ne [double]$$sv)) {$\n`
  FileWrite $R7 `    return @{ Ok = $$false; Message = 'REJECT:MARKER_SCHEMA_VERSION' }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  if (-not ($$marker.appId -is [string]) -or ($$marker.appId -cne $$EXPECTED_APP_ID)) {$\n`
  FileWrite $R7 `    return @{ Ok = $$false; Message = 'REJECT:MARKER_APP_ID' }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  if (-not ($$marker.createdEmpty -is [bool]) -or -not $$marker.createdEmpty) {$\n`
  FileWrite $R7 `    return @{ Ok = $$false; Message = 'REJECT:MARKER_CREATED_EMPTY' }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  $$ownedSubdirsRaw = $$marker.ownedSubdirs$\n`
  FileWrite $R7 `  if ($$null -eq $$ownedSubdirsRaw -or -not ($$ownedSubdirsRaw -is [System.Array])) {$\n`
  FileWrite $R7 `    return @{ Ok = $$false; Message = 'REJECT:MARKER_OWNED_SUBDIRS' }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  $$ownedFilesRaw = $$marker.ownedFiles$\n`
  FileWrite $R7 `  if ($$null -eq $$ownedFilesRaw -or -not ($$ownedFilesRaw -is [System.Array])) {$\n`
  FileWrite $R7 `    return @{ Ok = $$false; Message = 'REJECT:MARKER_OWNED_FILES' }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  $$cleanSubdirs = New-Object System.Collections.Generic.List[string]$\n`
  FileWrite $R7 `  $$seenSubdirs = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)$\n`
  FileWrite $R7 `  foreach ($$entry in $$ownedSubdirsRaw) {$\n`
  FileWrite $R7 `    if (-not (Test-ValidSingleSegment -Value $$entry)) {$\n`
  FileWrite $R7 `      continue$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if ($$ALLOWED_SUBDIRS -ccontains $$entry) {$\n`
  FileWrite $R7 `      if ($$seenSubdirs.Add($$entry)) {$\n`
  FileWrite $R7 `        $$cleanSubdirs.Add($$entry)$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  $$cleanFiles = New-Object System.Collections.Generic.List[string]$\n`
  FileWrite $R7 `  $$seenFiles = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)$\n`
  FileWrite $R7 `  foreach ($$entry in $$ownedFilesRaw) {$\n`
  FileWrite $R7 `    if (-not (Test-ValidSingleSegment -Value $$entry)) {$\n`
  FileWrite $R7 `      continue$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if ($$ALLOWED_ROOT_FILES -ccontains $$entry) {$\n`
  FileWrite $R7 `      if ($$seenFiles.Add($$entry)) {$\n`
  FileWrite $R7 `        $$cleanFiles.Add($$entry)$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  if ($$cleanSubdirs.Count -eq 0 -and $$cleanFiles.Count -eq 0) {$\n`
  FileWrite $R7 `    return @{ Ok = $$false; Message = 'REJECT:MARKER_OWNED_EMPTY' }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  if ([string]::IsNullOrWhiteSpace($$markerRead.IdentityKey)) {$\n`
  FileWrite $R7 `    return @{ Ok = $$false; Message = 'REJECT:MARKER_IDENTITY_UNAVAILABLE' }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  return @{$\n`
  FileWrite $R7 `    Ok = $$true$\n`
  FileWrite $R7 `    Message = ''$\n`
  FileWrite $R7 `    MarkerPath = $$markerPath$\n`
  FileWrite $R7 `    MarkerIdentityKey = $$markerRead.IdentityKey.ToUpperInvariant()$\n`
  FileWrite $R7 `    CleanSubdirs = $$cleanSubdirs$\n`
  FileWrite $R7 `    CleanFiles = $$cleanFiles$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `function Get-TopLevelIdentitySnapshot {$\n`
  FileWrite $R7 `  param($\n`
  FileWrite $R7 `    [string]$$RootFinalPath,$\n`
  FileWrite $R7 `    [System.Collections.Generic.List[string]]$$CleanSubdirs,$\n`
  FileWrite $R7 `    [System.Collections.Generic.List[string]]$$CleanFiles,$\n`
  FileWrite $R7 `    [string]$$MarkerIdentityKey$\n`
  FileWrite $R7 `  )$\n`
  FileWrite $R7 `  $$subdirEntries = New-Object System.Collections.Generic.List[object]$\n`
  FileWrite $R7 `  foreach ($$sub in $$CleanSubdirs) {$\n`
  FileWrite $R7 `    $$subPath = Join-Path $$RootFinalPath $$sub$\n`
  FileWrite $R7 `    $$subId = [JsllWin32Guard]::GetIdentity($$subPath)$\n`
  FileWrite $R7 `    if (-not $$subId.Exists) {$\n`
  FileWrite $R7 `      $$subdirEntries.Add(@{ name = $$sub; identityKey = 'ABSENT' })$\n`
  FileWrite $R7 `      continue$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if (-not $$subId.Opened) {$\n`
  FileWrite $R7 `      throw ('Cannot inspect top-level subdir handle: ' + $$subPath + ' (win32=' + $$subId.Win32Error + ')')$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if ($$subId.IsReparsePoint -or$\n`
  FileWrite $R7 `        -not [JsllWin32Guard]::IsDirectChildFinalPath($$subId.FinalPath, $$RootFinalPath) -or$\n`
  FileWrite $R7 `        -not [JsllWin32Guard]::IsUnderRootFinalPath($$subId.FinalPath, $$RootFinalPath)) {$\n`
  FileWrite $R7 `      $$subdirEntries.Add(@{ name = $$sub; identityKey = 'REPARSE' })$\n`
  FileWrite $R7 `      continue$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if (-not $$subId.IsDirectory) {$\n`
  FileWrite $R7 `      $$subdirEntries.Add(@{ name = $$sub; identityKey = 'TYPE_MISMATCH' })$\n`
  FileWrite $R7 `      continue$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    $$subdirEntries.Add(@{ name = $$sub; identityKey = $$subId.IdentityKey.ToUpperInvariant() })$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  $$fileEntries = New-Object System.Collections.Generic.List[object]$\n`
  FileWrite $R7 `  foreach ($$rf in $$CleanFiles) {$\n`
  FileWrite $R7 `    if ($$rf -ieq '.appdata-marker') {$\n`
  FileWrite $R7 `      $$fileEntries.Add(@{ name = '.appdata-marker'; identityKey = $$MarkerIdentityKey.ToUpperInvariant() })$\n`
  FileWrite $R7 `      continue$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    $$rfPath = Join-Path $$RootFinalPath $$rf$\n`
  FileWrite $R7 `    $$rfId = [JsllWin32Guard]::GetIdentity($$rfPath)$\n`
  FileWrite $R7 `    if (-not $$rfId.Exists) {$\n`
  FileWrite $R7 `      $$fileEntries.Add(@{ name = $$rf; identityKey = 'ABSENT' })$\n`
  FileWrite $R7 `      continue$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if (-not $$rfId.Opened) {$\n`
  FileWrite $R7 `      throw ('Cannot inspect top-level file handle: ' + $$rfPath + ' (win32=' + $$rfId.Win32Error + ')')$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if ($$rfId.IsReparsePoint -or$\n`
  FileWrite $R7 `        -not [JsllWin32Guard]::IsDirectChildFinalPath($$rfId.FinalPath, $$RootFinalPath) -or$\n`
  FileWrite $R7 `        -not [JsllWin32Guard]::IsUnderRootFinalPath($$rfId.FinalPath, $$RootFinalPath)) {$\n`
  FileWrite $R7 `      $$fileEntries.Add(@{ name = $$rf; identityKey = 'REPARSE' })$\n`
  FileWrite $R7 `      continue$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if ($$rfId.IsDirectory) {$\n`
  FileWrite $R7 `      $$fileEntries.Add(@{ name = $$rf; identityKey = 'TYPE_MISMATCH' })$\n`
  FileWrite $R7 `      continue$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    $$fileEntries.Add(@{ name = $$rf; identityKey = $$rfId.IdentityKey.ToUpperInvariant() })$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  return @{$\n`
  FileWrite $R7 `    Subdirs = $$subdirEntries$\n`
  FileWrite $R7 `    Files = $$fileEntries$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `function Remove-VerifiedSubtree {$\n`
  FileWrite $R7 `  param($\n`
  FileWrite $R7 `    [string]$$SubDirPath,$\n`
  FileWrite $R7 `    [JsllPinnedHandle]$$RootPin,$\n`
  FileWrite $R7 `    [System.Collections.Generic.List[string]]$$PreservedMessages,$\n`
  FileWrite $R7 `    [string]$$ExpectedIdentityKey = ''$\n`
  FileWrite $R7 `  )$\n`
  FileWrite $R7 `  $$preservedAny = $$false$\n`
  FileWrite $R7 `  $$activePins = New-Object System.Collections.Generic.List[JsllPinnedHandle]$\n`
  FileWrite $R7 `  $$stack = New-Object System.Collections.Generic.Stack[object]$\n`
  FileWrite $R7 `  $$stack.Push(@{$\n`
  FileWrite $R7 `    Path = $$SubDirPath$\n`
  FileWrite $R7 `    ExpectedIdentityKey = $$ExpectedIdentityKey$\n`
  FileWrite $R7 `    ParentPin = $$RootPin$\n`
  FileWrite $R7 `    ParentFrame = $$null$\n`
  FileWrite $R7 `    Pin = $$null$\n`
  FileWrite $R7 `    Expanded = $$false$\n`
  FileWrite $R7 `    HasPreserved = $$false$\n`
  FileWrite $R7 `  })$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  try {$\n`
  FileWrite $R7 `    while ($$stack.Count -gt 0) {$\n`
  FileWrite $R7 `      $$node = $$stack.Pop()$\n`
  FileWrite $R7 `      if ($$node.Expanded) {$\n`
  FileWrite $R7 `        $$curPin = [JsllPinnedHandle]$$node.Pin$\n`
  FileWrite $R7 `        $$remainingEntries = [System.IO.Directory]::GetFileSystemEntries($$curPin.FinalPath)$\n`
  FileWrite $R7 `        if ($$node.HasPreserved -or $$remainingEntries.Length -gt 0) {$\n`
  FileWrite $R7 `          if ($$null -ne $$node.ParentFrame) {$\n`
  FileWrite $R7 `            $$node.ParentFrame.HasPreserved = $$true$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `          $$preservedAny = $$true$\n`
  FileWrite $R7 `          $$null = $$activePins.Remove($$curPin)$\n`
  FileWrite $R7 `          $$curPin.Dispose()$\n`
  FileWrite $R7 `          continue$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `        $$delRes = [JsllWin32Guard]::DeletePinnedChild($$curPin, $$node.ParentPin, $$RootPin, $$true)$\n`
  FileWrite $R7 `        $$null = $$activePins.Remove($$curPin)$\n`
  FileWrite $R7 `        $$curPin.Dispose()$\n`
  FileWrite $R7 `        if ($$delRes -eq 'DELETED' -or $$delRes -eq 'MISSING') {$\n`
  FileWrite $R7 `          continue$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        if ($$delRes -eq 'DIR_NOT_EMPTY') {$\n`
  FileWrite $R7 `          if ($$null -ne $$node.ParentFrame) {$\n`
  FileWrite $R7 `            $$node.ParentFrame.HasPreserved = $$true$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `          $$preservedAny = $$true$\n`
  FileWrite $R7 `          continue$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        if ($$delRes -eq 'REPARSE' -or $$delRes -eq 'PATH_ESCAPE') {$\n`
  FileWrite $R7 `          $$null = $$PreservedMessages.Add("PRESERVED:REPARSE_SUBDIR:$$($$node.Path)")$\n`
  FileWrite $R7 `          if ($$null -ne $$node.ParentFrame) {$\n`
  FileWrite $R7 `            $$node.ParentFrame.HasPreserved = $$true$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `          $$preservedAny = $$true$\n`
  FileWrite $R7 `          continue$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        throw ('Failed to delete directory ' + $$node.Path + ' (' + $$delRes + ')')$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `      $$curPath = [string]$$node.Path$\n`
  FileWrite $R7 `      $$parentPin = [JsllPinnedHandle]$$node.ParentPin$\n`
  FileWrite $R7 `      $$dirPin = [JsllWin32Guard]::OpenPinnedDirectory($$curPath)$\n`
  FileWrite $R7 `      if (-not $$dirPin.Exists) {$\n`
  FileWrite $R7 `        $$dirPin.Dispose()$\n`
  FileWrite $R7 `        continue$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if ($$dirPin.IsReparsePoint) {$\n`
  FileWrite $R7 `        $$dirPin.Dispose()$\n`
  FileWrite $R7 `        $$null = $$PreservedMessages.Add("PRESERVED:REPARSE_SUBDIR:$$curPath")$\n`
  FileWrite $R7 `        if ($$null -ne $$node.ParentFrame) {$\n`
  FileWrite $R7 `          $$node.ParentFrame.HasPreserved = $$true$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        $$preservedAny = $$true$\n`
  FileWrite $R7 `        continue$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if (-not $$dirPin.IsDirectory) {$\n`
  FileWrite $R7 `        $$dirPin.Dispose()$\n`
  FileWrite $R7 `        if (-not [string]::IsNullOrWhiteSpace([string]$$node.ExpectedIdentityKey)) {$\n`
  FileWrite $R7 `          $$null = $$PreservedMessages.Add("PRESERVED:IDENTITY_CHANGED:$$curPath")$\n`
  FileWrite $R7 `          if ($$null -ne $$node.ParentFrame) {$\n`
  FileWrite $R7 `            $$node.ParentFrame.HasPreserved = $$true$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `          $$preservedAny = $$true$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        continue$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if (-not $$dirPin.Pinned) {$\n`
  FileWrite $R7 `        $$winErr = $$dirPin.Win32Error$\n`
  FileWrite $R7 `        $$rej = $$dirPin.RejectReason$\n`
  FileWrite $R7 `        $$dirPin.Dispose()$\n`
  FileWrite $R7 `        throw ('Cannot pin directory handle: ' + $$curPath + ' (win32=' + $$winErr + ' reason=' + $$rej + ')')$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if (-not [JsllWin32Guard]::IsDirectChildFinalPath($$dirPin.FinalPath, $$parentPin.FinalPath) -or$\n`
  FileWrite $R7 `          -not [JsllWin32Guard]::IsUnderRootFinalPath($$dirPin.FinalPath, $$RootPin.FinalPath)) {$\n`
  FileWrite $R7 `        $$dirPin.Dispose()$\n`
  FileWrite $R7 `        $$null = $$PreservedMessages.Add("PRESERVED:REPARSE_SUBDIR:$$curPath")$\n`
  FileWrite $R7 `        if ($$null -ne $$node.ParentFrame) {$\n`
  FileWrite $R7 `          $$node.ParentFrame.HasPreserved = $$true$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        $$preservedAny = $$true$\n`
  FileWrite $R7 `        continue$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if (-not [string]::IsNullOrWhiteSpace([string]$$node.ExpectedIdentityKey) -and$\n`
  FileWrite $R7 `          $$dirPin.IdentityKey.ToUpperInvariant() -cne ([string]$$node.ExpectedIdentityKey).ToUpperInvariant()) {$\n`
  FileWrite $R7 `        $$dirPin.Dispose()$\n`
  FileWrite $R7 `        $$null = $$PreservedMessages.Add("PRESERVED:IDENTITY_CHANGED:$$curPath")$\n`
  FileWrite $R7 `        if ($$null -ne $$node.ParentFrame) {$\n`
  FileWrite $R7 `          $$node.ParentFrame.HasPreserved = $$true$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        $$preservedAny = $$true$\n`
  FileWrite $R7 `        continue$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `      $$null = $$activePins.Add($$dirPin)$\n`
  FileWrite $R7 `      $$curFrame = @{$\n`
  FileWrite $R7 `        Path = $$dirPin.FinalPath$\n`
  FileWrite $R7 `        ParentPin = $$parentPin$\n`
  FileWrite $R7 `        ParentFrame = $$node.ParentFrame$\n`
  FileWrite $R7 `        Pin = $$dirPin$\n`
  FileWrite $R7 `        Expanded = $$true$\n`
  FileWrite $R7 `        HasPreserved = $$false$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      $$stack.Push($$curFrame)$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `      $$entries = [System.IO.Directory]::GetFileSystemEntries($$dirPin.FinalPath)$\n`
  FileWrite $R7 `      foreach ($$entryPath in $$entries) {$\n`
  FileWrite $R7 `        $$childId = [JsllWin32Guard]::GetIdentity($$entryPath)$\n`
  FileWrite $R7 `        if (-not $$childId.Exists) {$\n`
  FileWrite $R7 `          continue$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        if (-not $$childId.Opened) {$\n`
  FileWrite $R7 `          throw ('Cannot open entry handle: ' + $$entryPath + ' (win32=' + $$childId.Win32Error + ')')$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        if ($$childId.IsReparsePoint -or$\n`
  FileWrite $R7 `            -not [JsllWin32Guard]::IsDirectChildFinalPath($$childId.FinalPath, $$dirPin.FinalPath) -or$\n`
  FileWrite $R7 `            -not [JsllWin32Guard]::IsUnderRootFinalPath($$childId.FinalPath, $$RootPin.FinalPath)) {$\n`
  FileWrite $R7 `          if ($$childId.IsDirectory) {$\n`
  FileWrite $R7 `            $$null = $$PreservedMessages.Add("PRESERVED:REPARSE_SUBDIR:$$entryPath")$\n`
  FileWrite $R7 `          } else {$\n`
  FileWrite $R7 `            $$null = $$PreservedMessages.Add("PRESERVED:REPARSE_FILE:$$entryPath")$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `          $$curFrame.HasPreserved = $$true$\n`
  FileWrite $R7 `          $$preservedAny = $$true$\n`
  FileWrite $R7 `          continue$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        if ($$childId.IsDirectory) {$\n`
  FileWrite $R7 `          $$stack.Push(@{$\n`
  FileWrite $R7 `            Path = $$entryPath$\n`
  FileWrite $R7 `            ExpectedIdentityKey = $$childId.IdentityKey.ToUpperInvariant()$\n`
  FileWrite $R7 `            ParentPin = $$dirPin$\n`
  FileWrite $R7 `            ParentFrame = $$curFrame$\n`
  FileWrite $R7 `            Pin = $$null$\n`
  FileWrite $R7 `            Expanded = $$false$\n`
  FileWrite $R7 `            HasPreserved = $$false$\n`
  FileWrite $R7 `          })$\n`
  FileWrite $R7 `          continue$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `        $$filePin = [JsllWin32Guard]::OpenPinnedFile($$entryPath)$\n`
  FileWrite $R7 `        try {$\n`
  FileWrite $R7 `          if (-not $$filePin.Exists) {$\n`
  FileWrite $R7 `            continue$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `          if ($$filePin.IsReparsePoint) {$\n`
  FileWrite $R7 `            $$null = $$PreservedMessages.Add("PRESERVED:REPARSE_FILE:$$entryPath")$\n`
  FileWrite $R7 `            $$curFrame.HasPreserved = $$true$\n`
  FileWrite $R7 `            $$preservedAny = $$true$\n`
  FileWrite $R7 `            continue$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `          if ($$filePin.IsDirectory -or$\n`
  FileWrite $R7 `              ($$filePin.Opened -and $$filePin.IdentityKey.ToUpperInvariant() -cne $$childId.IdentityKey.ToUpperInvariant())) {$\n`
  FileWrite $R7 `            $$null = $$PreservedMessages.Add("PRESERVED:IDENTITY_CHANGED:$$entryPath")$\n`
  FileWrite $R7 `            $$curFrame.HasPreserved = $$true$\n`
  FileWrite $R7 `            $$preservedAny = $$true$\n`
  FileWrite $R7 `            continue$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `          if (-not $$filePin.Pinned) {$\n`
  FileWrite $R7 `            throw ('Cannot pin file handle: ' + $$entryPath + ' (win32=' + $$filePin.Win32Error + ' reason=' + $$filePin.RejectReason + ')')$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `          if (-not [JsllWin32Guard]::IsDirectChildFinalPath($$filePin.FinalPath, $$dirPin.FinalPath) -or$\n`
  FileWrite $R7 `              -not [JsllWin32Guard]::IsUnderRootFinalPath($$filePin.FinalPath, $$RootPin.FinalPath)) {$\n`
  FileWrite $R7 `            $$null = $$PreservedMessages.Add("PRESERVED:REPARSE_FILE:$$entryPath")$\n`
  FileWrite $R7 `            $$curFrame.HasPreserved = $$true$\n`
  FileWrite $R7 `            $$preservedAny = $$true$\n`
  FileWrite $R7 `            continue$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `          $$fileDel = [JsllWin32Guard]::DeletePinnedChild($$filePin, $$dirPin, $$RootPin, $$false)$\n`
  FileWrite $R7 `          if ($$fileDel -eq 'DELETED' -or $$fileDel -eq 'MISSING') {$\n`
  FileWrite $R7 `            continue$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `          if ($$fileDel -eq 'REPARSE' -or $$fileDel -eq 'PATH_ESCAPE') {$\n`
  FileWrite $R7 `            $$null = $$PreservedMessages.Add("PRESERVED:REPARSE_FILE:$$entryPath")$\n`
  FileWrite $R7 `            $$curFrame.HasPreserved = $$true$\n`
  FileWrite $R7 `            $$preservedAny = $$true$\n`
  FileWrite $R7 `            continue$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `          throw ('Failed to delete file ' + $$entryPath + ' (' + $$fileDel + ')')$\n`
  FileWrite $R7 `        } finally {$\n`
  FileWrite $R7 `          $$filePin.Dispose()$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  } finally {$\n`
  FileWrite $R7 `    for ($$i = $$activePins.Count - 1; $$i -ge 0; $$i--) {$\n`
  FileWrite $R7 `      $$activePins[$$i].Dispose()$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  return $$preservedAny$\n`
  FileWrite $R7 `}$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `try {$\n`
  FileWrite $R7 `  if ([string]::IsNullOrWhiteSpace($$TargetDir)) {$\n`
  FileWrite $R7 `    Write-Output 'REJECT:EMPTY_TARGET'$\n`
  FileWrite $R7 `    exit 20$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  $$trimmed = $$TargetDir.Trim()$\n`
  FileWrite $R7 `  if ($$trimmed.StartsWith([string][char]92 + [char]92)) {$\n`
  FileWrite $R7 `    Write-Output 'REJECT:UNC_PATH'$\n`
  FileWrite $R7 `    exit 20$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `  if ($$trimmed -notmatch '^[A-Za-z]:[\\/]') {$\n`
  FileWrite $R7 `    Write-Output 'REJECT:NON_DRIVE_ABSOLUTE_PATH'$\n`
  FileWrite $R7 `    exit 20$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  $$full = [System.IO.Path]::GetFullPath($$trimmed).TrimEnd([char]92)$\n`
  FileWrite $R7 `  $$lexicalReject = Test-ForbiddenTargetPath -CandidatePath $$full$\n`
  FileWrite $R7 `  if ($$lexicalReject) {$\n`
  FileWrite $R7 `    Write-Output $$lexicalReject$\n`
  FileWrite $R7 `    exit 20$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  $$ancRes = Assert-AncestorsNotReparse -TargetPath $$full$\n`
  FileWrite $R7 `  if ($$ancRes.ExitCode -ne 0) {$\n`
  FileWrite $R7 `    Write-Output $$ancRes.Message$\n`
  FileWrite $R7 `    exit $$ancRes.ExitCode$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  if ($$Mode -eq 'check') {$\n`
  FileWrite $R7 `    $$targetId = [JsllWin32Guard]::GetIdentity($$full)$\n`
  FileWrite $R7 `    if (-not $$targetId.Exists -or -not $$targetId.Opened -or -not $$targetId.IsDirectory) {$\n`
  FileWrite $R7 `      Write-Output "REJECT:NOT_DIRECTORY:$$full"$\n`
  FileWrite $R7 `      exit 20$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if ($$targetId.IsReparsePoint) {$\n`
  FileWrite $R7 `      Write-Output "REJECT:REPARSE_ANCESTOR:$$full"$\n`
  FileWrite $R7 `      exit 21$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if ([string]::IsNullOrWhiteSpace($$targetId.IdentityKey) -or [string]::IsNullOrWhiteSpace($$targetId.FinalPath)) {$\n`
  FileWrite $R7 `      Write-Output "REJECT:IDENTITY_UNAVAILABLE:$$full"$\n`
  FileWrite $R7 `      exit 23$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    $$targetFinalPath = $$targetId.FinalPath$\n`
  FileWrite $R7 `    $$finalReject = Test-ForbiddenTargetPath -CandidatePath $$targetFinalPath$\n`
  FileWrite $R7 `    if ($$finalReject) {$\n`
  FileWrite $R7 `      Write-Output $$finalReject$\n`
  FileWrite $R7 `      exit 20$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    $$ancFinalRes = Assert-AncestorsNotReparse -TargetPath $$targetFinalPath$\n`
  FileWrite $R7 `    if ($$ancFinalRes.ExitCode -ne 0) {$\n`
  FileWrite $R7 `      Write-Output $$ancFinalRes.Message$\n`
  FileWrite $R7 `      exit $$ancFinalRes.ExitCode$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    $$parsedMarker = Read-AndValidateMarker -RootFinalPath $$targetFinalPath$\n`
  FileWrite $R7 `    if (-not $$parsedMarker.Ok) {$\n`
  FileWrite $R7 `      Write-Output $$parsedMarker.Message$\n`
  FileWrite $R7 `      exit 22$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if (-not [string]::IsNullOrWhiteSpace($$SnapshotFile)) {$\n`
  FileWrite $R7 `      $$snapFull = [System.IO.Path]::GetFullPath($$SnapshotFile.Trim())$\n`
  FileWrite $R7 `      $$snapId = [JsllWin32Guard]::GetIdentity($$snapFull)$\n`
  FileWrite $R7 `      if ($$snapId.Exists -and $$snapId.IsReparsePoint) {$\n`
  FileWrite $R7 `        Write-Output "REJECT:SNAPSHOT_REPARSE:$$snapFull"$\n`
  FileWrite $R7 `        exit 23$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      $$snapParent = [System.IO.Path]::GetDirectoryName($$snapFull)$\n`
  FileWrite $R7 `      if (-not [string]::IsNullOrWhiteSpace($$snapParent) -and -not [System.IO.Directory]::Exists($$snapParent)) {$\n`
  FileWrite $R7 `        $$null = [System.IO.Directory]::CreateDirectory($$snapParent)$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      $$topSnap = Get-TopLevelIdentitySnapshot -RootFinalPath $$targetFinalPath -CleanSubdirs $$parsedMarker.CleanSubdirs -CleanFiles $$parsedMarker.CleanFiles -MarkerIdentityKey $$parsedMarker.MarkerIdentityKey$\n`
  FileWrite $R7 `      $$snapPayload = [ordered]@{$\n`
  FileWrite $R7 `        schemaVersion = 1$\n`
  FileWrite $R7 `        rootIdentityKey = $$targetId.IdentityKey.ToUpperInvariant()$\n`
  FileWrite $R7 `        rootFinalPath = $$targetFinalPath$\n`
  FileWrite $R7 `        markerIdentityKey = $$parsedMarker.MarkerIdentityKey.ToUpperInvariant()$\n`
  FileWrite $R7 `        subdirs = $$topSnap.Subdirs.ToArray()$\n`
  FileWrite $R7 `        files = $$topSnap.Files.ToArray()$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      $$snapJson = $$snapPayload | ConvertTo-Json -Depth 6$\n`
  FileWrite $R7 `      [JsllWin32Guard]::WriteTextAtomically($$snapFull, ($$snapJson + [char]10))$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    Write-Output ('OK:CHECK:' + $$targetId.IdentityKey + ':' + $$full)$\n`
  FileWrite $R7 `    exit 0$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `  $$rootPin = $$null$\n`
  FileWrite $R7 `  try {$\n`
  FileWrite $R7 `    $$rootPin = [JsllWin32Guard]::OpenPinnedDirectory($$full)$\n`
  FileWrite $R7 `    if (-not $$rootPin.Exists) {$\n`
  FileWrite $R7 `      Write-Output "REJECT:NOT_DIRECTORY:$$full"$\n`
  FileWrite $R7 `      exit 20$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if ($$rootPin.IsReparsePoint) {$\n`
  FileWrite $R7 `      Write-Output "REJECT:REPARSE_ANCESTOR:$$full"$\n`
  FileWrite $R7 `      exit 21$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if (-not $$rootPin.Opened -or -not $$rootPin.IsDirectory) {$\n`
  FileWrite $R7 `      Write-Output "REJECT:NOT_DIRECTORY:$$full"$\n`
  FileWrite $R7 `      exit 20$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    if (-not $$rootPin.Pinned -or [string]::IsNullOrWhiteSpace($$rootPin.IdentityKey) -or [string]::IsNullOrWhiteSpace($$rootPin.FinalPath)) {$\n`
  FileWrite $R7 `      Write-Output "REJECT:IDENTITY_UNAVAILABLE:$$full"$\n`
  FileWrite $R7 `      exit 23$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    $$rootFinalPath = $$rootPin.FinalPath$\n`
  FileWrite $R7 `    $$finalReject = Test-ForbiddenTargetPath -CandidatePath $$rootFinalPath$\n`
  FileWrite $R7 `    if ($$finalReject) {$\n`
  FileWrite $R7 `      Write-Output $$finalReject$\n`
  FileWrite $R7 `      exit 20$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    $$ancFinalRes = Assert-AncestorsNotReparse -TargetPath $$rootFinalPath$\n`
  FileWrite $R7 `    if ($$ancFinalRes.ExitCode -ne 0) {$\n`
  FileWrite $R7 `      Write-Output $$ancFinalRes.Message$\n`
  FileWrite $R7 `      exit $$ancFinalRes.ExitCode$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    if (-not [string]::IsNullOrWhiteSpace($$ExpectedId)) {$\n`
  FileWrite $R7 `      $$expectedTrimmed = $$ExpectedId.Trim().ToUpperInvariant()$\n`
  FileWrite $R7 `      if ($$expectedTrimmed -notmatch '^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$$' -or $$expectedTrimmed -cne $$rootPin.IdentityKey.ToUpperInvariant()) {$\n`
  FileWrite $R7 `        Write-Output ('REJECT:DIR_IDENTITY_MISMATCH:expected=' + $$expectedTrimmed + ':actual=' + $$rootPin.IdentityKey)$\n`
  FileWrite $R7 `        exit 23$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    $$parsedMarker = Read-AndValidateMarker -RootFinalPath $$rootFinalPath$\n`
  FileWrite $R7 `    if (-not $$parsedMarker.Ok) {$\n`
  FileWrite $R7 `      Write-Output $$parsedMarker.Message$\n`
  FileWrite $R7 `      exit 22$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    if ([string]::IsNullOrWhiteSpace($$ExpectedId)) {$\n`
  FileWrite $R7 `      Write-Output 'REJECT:DIR_IDENTITY_MISMATCH:MISSING_EXPECTED_ID'$\n`
  FileWrite $R7 `      exit 23$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    $$expectedTrimmed2 = $$ExpectedId.Trim().ToUpperInvariant()$\n`
  FileWrite $R7 `    if ($$expectedTrimmed2 -notmatch '^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$$' -or $$expectedTrimmed2 -cne $$rootPin.IdentityKey.ToUpperInvariant()) {$\n`
  FileWrite $R7 `      Write-Output ('REJECT:DIR_IDENTITY_MISMATCH:expected=' + $$expectedTrimmed2 + ':actual=' + $$rootPin.IdentityKey)$\n`
  FileWrite $R7 `      exit 23$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    $$cleanSubdirs = $$parsedMarker.CleanSubdirs$\n`
  FileWrite $R7 `    $$cleanFiles = $$parsedMarker.CleanFiles$\n`
  FileWrite $R7 `    $$markerPath = [string]$$parsedMarker.MarkerPath$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    $$expectedSubdirIds = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([System.StringComparer]::OrdinalIgnoreCase)$\n`
  FileWrite $R7 `    $$expectedFileIds = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([System.StringComparer]::OrdinalIgnoreCase)$\n`
  FileWrite $R7 `    $$expectedMarkerId = $$parsedMarker.MarkerIdentityKey.ToUpperInvariant()$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    if (-not [string]::IsNullOrWhiteSpace($$SnapshotFile)) {$\n`
  FileWrite $R7 `      $$snapFull = [System.IO.Path]::GetFullPath($$SnapshotFile.Trim())$\n`
  FileWrite $R7 `      $$snapId = [JsllWin32Guard]::GetIdentity($$snapFull)$\n`
  FileWrite $R7 `      if (-not $$snapId.Exists -or -not $$snapId.Opened -or $$snapId.IsDirectory) {$\n`
  FileWrite $R7 `        Write-Output "REJECT:SNAPSHOT_MISSING:$$snapFull"$\n`
  FileWrite $R7 `        exit 23$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if ($$snapId.IsReparsePoint) {$\n`
  FileWrite $R7 `        Write-Output "REJECT:SNAPSHOT_REPARSE:$$snapFull"$\n`
  FileWrite $R7 `        exit 23$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      $$snapObj = $$null$\n`
  FileWrite $R7 `      try {$\n`
  FileWrite $R7 `        $$snapRaw = [System.IO.File]::ReadAllText($$snapFull, [System.Text.Encoding]::UTF8)$\n`
  FileWrite $R7 `        $$snapObj = $$snapRaw | ConvertFrom-Json -ErrorAction Stop$\n`
  FileWrite $R7 `      } catch {$\n`
  FileWrite $R7 `        Write-Output 'REJECT:SNAPSHOT_INVALID_JSON'$\n`
  FileWrite $R7 `        exit 23$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if ($$null -eq $$snapObj -or [int]$$snapObj.schemaVersion -ne 1) {$\n`
  FileWrite $R7 `        Write-Output 'REJECT:SNAPSHOT_SCHEMA'$\n`
  FileWrite $R7 `        exit 23$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if (-not ($$snapObj.rootIdentityKey -is [string]) -or $$snapObj.rootIdentityKey.ToUpperInvariant() -cne $$expectedTrimmed2) {$\n`
  FileWrite $R7 `        Write-Output 'REJECT:SNAPSHOT_ROOT_MISMATCH'$\n`
  FileWrite $R7 `        exit 23$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if (-not ($$snapObj.markerIdentityKey -is [string]) -or $$snapObj.markerIdentityKey.ToUpperInvariant() -cne $$expectedMarkerId) {$\n`
  FileWrite $R7 `        Write-Output "PRESERVED:IDENTITY_CHANGED:$$markerPath"$\n`
  FileWrite $R7 `        Write-Output "REJECT:MARKER_IDENTITY_MISMATCH:$$markerPath"$\n`
  FileWrite $R7 `        exit 23$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      foreach ($$item in @($$snapObj.subdirs)) {$\n`
  FileWrite $R7 `        if ($$null -ne $$item -and ($$item.name -is [string]) -and ($$item.identityKey -is [string])) {$\n`
  FileWrite $R7 `          $$expectedSubdirIds[$$item.name] = $$item.identityKey.ToUpperInvariant()$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      foreach ($$item in @($$snapObj.files)) {$\n`
  FileWrite $R7 `        if ($$null -ne $$item -and ($$item.name -is [string]) -and ($$item.identityKey -is [string])) {$\n`
  FileWrite $R7 `          $$expectedFileIds[$$item.name] = $$item.identityKey.ToUpperInvariant()$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    } else {$\n`
  FileWrite $R7 `      $$topSnap = Get-TopLevelIdentitySnapshot -RootFinalPath $$rootFinalPath -CleanSubdirs $$cleanSubdirs -CleanFiles $$cleanFiles -MarkerIdentityKey $$expectedMarkerId$\n`
  FileWrite $R7 `      foreach ($$item in $$topSnap.Subdirs) {$\n`
  FileWrite $R7 `        $$expectedSubdirIds[[string]$$item.name] = ([string]$$item.identityKey).ToUpperInvariant()$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      foreach ($$item in $$topSnap.Files) {$\n`
  FileWrite $R7 `        $$expectedFileIds[[string]$$item.name] = ([string]$$item.identityKey).ToUpperInvariant()$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    $$preserved = $$false$\n`
  FileWrite $R7 `    foreach ($$sub in $$cleanSubdirs) {$\n`
  FileWrite $R7 `      $$subPath = Join-Path $$rootFinalPath $$sub$\n`
  FileWrite $R7 `      $$expSubId = if ($$expectedSubdirIds.ContainsKey($$sub)) { $$expectedSubdirIds[$$sub] } else { 'ABSENT' }$\n`
  FileWrite $R7 `      if ($$expSubId -ceq 'REPARSE') {$\n`
  FileWrite $R7 `        Write-Output "PRESERVED:REPARSE_SUBDIR:$$subPath"$\n`
  FileWrite $R7 `        $$preserved = $$true$\n`
  FileWrite $R7 `        continue$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if ($$expSubId -ceq 'TYPE_MISMATCH') {$\n`
  FileWrite $R7 `        Write-Output "PRESERVED:IDENTITY_CHANGED:$$subPath"$\n`
  FileWrite $R7 `        $$preserved = $$true$\n`
  FileWrite $R7 `        continue$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if ($$expSubId -ceq 'ABSENT') {$\n`
  FileWrite $R7 `        $$curSubId = [JsllWin32Guard]::GetIdentity($$subPath)$\n`
  FileWrite $R7 `        if ($$curSubId.Exists) {$\n`
  FileWrite $R7 `          Write-Output "PRESERVED:IDENTITY_CHANGED:$$subPath"$\n`
  FileWrite $R7 `          $$preserved = $$true$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        continue$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      $$subMessages = New-Object System.Collections.Generic.List[string]$\n`
  FileWrite $R7 `      $$subPreserved = Remove-VerifiedSubtree -SubDirPath $$subPath -RootPin $$rootPin -PreservedMessages $$subMessages -ExpectedIdentityKey $$expSubId$\n`
  FileWrite $R7 `      foreach ($$msg in $$subMessages) {$\n`
  FileWrite $R7 `        Write-Output $$msg$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if ($$subPreserved) {$\n`
  FileWrite $R7 `        $$preserved = $$true$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    $$deleteMarkerLast = $$false$\n`
  FileWrite $R7 `    foreach ($$rf in $$cleanFiles) {$\n`
  FileWrite $R7 `      if ($$rf -ieq '.appdata-marker') {$\n`
  FileWrite $R7 `        $$deleteMarkerLast = $$true$\n`
  FileWrite $R7 `        continue$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      $$rfPath = Join-Path $$rootFinalPath $$rf$\n`
  FileWrite $R7 `      $$expRfId = if ($$expectedFileIds.ContainsKey($$rf)) { $$expectedFileIds[$$rf] } else { 'ABSENT' }$\n`
  FileWrite $R7 `      if ($$expRfId -ceq 'REPARSE') {$\n`
  FileWrite $R7 `        Write-Output "PRESERVED:REPARSE_FILE:$$rfPath"$\n`
  FileWrite $R7 `        $$preserved = $$true$\n`
  FileWrite $R7 `        continue$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      if ($$expRfId -ceq 'TYPE_MISMATCH') {$\n`
  FileWrite $R7 `        Write-Output "PRESERVED:IDENTITY_CHANGED:$$rfPath"$\n`
  FileWrite $R7 `        $$preserved = $$true$\n`
  FileWrite $R7 `        continue$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `      $$rfPin = [JsllWin32Guard]::OpenPinnedFile($$rfPath)$\n`
  FileWrite $R7 `      try {$\n`
  FileWrite $R7 `        if (-not $$rfPin.Exists) {$\n`
  FileWrite $R7 `          continue$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        if ($$rfPin.IsReparsePoint) {$\n`
  FileWrite $R7 `          Write-Output "PRESERVED:REPARSE_FILE:$$rfPath"$\n`
  FileWrite $R7 `          $$preserved = $$true$\n`
  FileWrite $R7 `          continue$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        if ($$expRfId -ceq 'ABSENT' -or $$rfPin.IsDirectory) {$\n`
  FileWrite $R7 `          Write-Output "PRESERVED:IDENTITY_CHANGED:$$rfPath"$\n`
  FileWrite $R7 `          $$preserved = $$true$\n`
  FileWrite $R7 `          continue$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        if (-not $$rfPin.Pinned) {$\n`
  FileWrite $R7 `          throw ('Cannot pin root file handle: ' + $$rfPath + ' (win32=' + $$rfPin.Win32Error + ' reason=' + $$rfPin.RejectReason + ')')$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        if ($$rfPin.IdentityKey.ToUpperInvariant() -cne $$expRfId) {$\n`
  FileWrite $R7 `          Write-Output "PRESERVED:IDENTITY_CHANGED:$$rfPath"$\n`
  FileWrite $R7 `          $$preserved = $$true$\n`
  FileWrite $R7 `          continue$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        if (-not [JsllWin32Guard]::IsDirectChildFinalPath($$rfPin.FinalPath, $$rootFinalPath)) {$\n`
  FileWrite $R7 `          Write-Output "PRESERVED:REPARSE_FILE:$$rfPath"$\n`
  FileWrite $R7 `          $$preserved = $$true$\n`
  FileWrite $R7 `          continue$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        $$rfDel = [JsllWin32Guard]::DeletePinnedChild($$rfPin, $$rootPin, $$rootPin, $$false)$\n`
  FileWrite $R7 `        if ($$rfDel -eq 'REPARSE' -or $$rfDel -eq 'PATH_ESCAPE') {$\n`
  FileWrite $R7 `          Write-Output "PRESERVED:REPARSE_FILE:$$rfPath"$\n`
  FileWrite $R7 `          $$preserved = $$true$\n`
  FileWrite $R7 `          continue$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `        if ($$rfDel -ne 'DELETED' -and $$rfDel -ne 'MISSING') {$\n`
  FileWrite $R7 `          throw ('Failed to delete root file ' + $$rfPath + ' (' + $$rfDel + ')')$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `      } finally {$\n`
  FileWrite $R7 `        $$rfPin.Dispose()$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    if ($$deleteMarkerLast) {$\n`
  FileWrite $R7 `      $$mkPin = [JsllWin32Guard]::OpenPinnedFile($$markerPath)$\n`
  FileWrite $R7 `      try {$\n`
  FileWrite $R7 `        if ($$mkPin.Exists) {$\n`
  FileWrite $R7 `          if ($$mkPin.IsReparsePoint -or -not [JsllWin32Guard]::IsDirectChildFinalPath($$mkPin.FinalPath, $$rootFinalPath)) {$\n`
  FileWrite $R7 `            Write-Output "PRESERVED:REPARSE_FILE:$$markerPath"$\n`
  FileWrite $R7 `            $$preserved = $$true$\n`
  FileWrite $R7 `          } elseif ($$mkPin.IsDirectory) {$\n`
  FileWrite $R7 `            Write-Output "PRESERVED:IDENTITY_CHANGED:$$markerPath"$\n`
  FileWrite $R7 `            $$preserved = $$true$\n`
  FileWrite $R7 `          } elseif (-not $$mkPin.Pinned) {$\n`
  FileWrite $R7 `            throw ('Cannot pin marker file handle: ' + $$markerPath + ' (win32=' + $$mkPin.Win32Error + ' reason=' + $$mkPin.RejectReason + ')')$\n`
  FileWrite $R7 `          } elseif ($$mkPin.IdentityKey.ToUpperInvariant() -cne $$expectedMarkerId) {$\n`
  FileWrite $R7 `            Write-Output "PRESERVED:IDENTITY_CHANGED:$$markerPath"$\n`
  FileWrite $R7 `            $$preserved = $$true$\n`
  FileWrite $R7 `          } else {$\n`
  FileWrite $R7 `            $$mkDel = [JsllWin32Guard]::DeletePinnedChild($$mkPin, $$rootPin, $$rootPin, $$false)$\n`
  FileWrite $R7 `            if ($$mkDel -eq 'REPARSE' -or $$mkDel -eq 'PATH_ESCAPE') {$\n`
  FileWrite $R7 `              Write-Output "PRESERVED:REPARSE_FILE:$$markerPath"$\n`
  FileWrite $R7 `              $$preserved = $$true$\n`
  FileWrite $R7 `            } elseif ($$mkDel -ne 'DELETED' -and $$mkDel -ne 'MISSING') {$\n`
  FileWrite $R7 `              throw ('Failed to delete marker file ' + $$markerPath + ' (' + $$mkDel + ')')$\n`
  FileWrite $R7 `            }$\n`
  FileWrite $R7 `          }$\n`
  FileWrite $R7 `        }$\n`
  FileWrite $R7 `      } finally {$\n`
  FileWrite $R7 `        $$mkPin.Dispose()$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `$\n`
  FileWrite $R7 `    $$remaining = [System.IO.Directory]::GetFileSystemEntries($$rootFinalPath)$\n`
  FileWrite $R7 `    if ($$remaining.Length -eq 0 -and -not $$preserved) {$\n`
  FileWrite $R7 `      $$rootDel = [JsllWin32Guard]::DeletePinnedRoot($$rootPin, $$expectedTrimmed2)$\n`
  FileWrite $R7 `      $$rootPin.Dispose()$\n`
  FileWrite $R7 `      if ($$rootDel -eq 'DELETED') {$\n`
  FileWrite $R7 `        Write-Output "OK:CLEAN_REMOVED_ROOT:$$full"$\n`
  FileWrite $R7 `      } elseif ($$rootDel -eq 'DIR_NOT_EMPTY') {$\n`
  FileWrite $R7 `        Write-Output "OK:CLEAN_PRESERVED_ROOT:$$full"$\n`
  FileWrite $R7 `      } else {$\n`
  FileWrite $R7 `        throw ('Failed to delete root directory ' + $$full + ' (' + $$rootDel + ')')$\n`
  FileWrite $R7 `      }$\n`
  FileWrite $R7 `    } else {$\n`
  FileWrite $R7 `      Write-Output "OK:CLEAN_PRESERVED_ROOT:$$full"$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `    exit 0$\n`
  FileWrite $R7 `  } finally {$\n`
  FileWrite $R7 `    if ($$null -ne $$rootPin) {$\n`
  FileWrite $R7 `      $$rootPin.Dispose()$\n`
  FileWrite $R7 `    }$\n`
  FileWrite $R7 `  }$\n`
  FileWrite $R7 `} catch {$\n`
  FileWrite $R7 `  Write-Output ('REJECT:EXCEPTION:' + $$_.Exception.Message)$\n`
  FileWrite $R7 `  exit 23$\n`
  FileWrite $R7 `}$\n`
  ; === END UNINSTALL_CLEANUP_GUARD_PS1 ===
  FileClose $R7
!macroend

!macro _invokeUninstallGuard tag mode targetDir expectedId snapshotFile
  StrCpy $R9 "1"
  StrCpy $R8 ""
  StrCpy $R1 "${targetDir}"
  StrCpy $R6 "${expectedId}"
  StrCpy $3 "${snapshotFile}"
  StrCmp $R1 "" _guard_done_${tag}
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_UNINST_DIR", t "$R1")'
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_UNINST_MODE", t "${mode}")'
  StrCmp $R6 "" _guard_clear_exp_${tag}
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_UNINST_EXPECTED_ID", t "$R6")'
  Goto _guard_set_snap_${tag}
  _guard_clear_exp_${tag}:
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_UNINST_EXPECTED_ID", i 0)'
  _guard_set_snap_${tag}:
  StrCmp $3 "" _guard_clear_snap_${tag}
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_UNINST_SNAPSHOT_FILE", t "$3")'
  Goto _guard_exec_${tag}
  _guard_clear_snap_${tag}:
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_UNINST_SNAPSHOT_FILE", i 0)'
  _guard_exec_${tag}:
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\jsll-uninstall-guard.ps1"'
  Pop $R9
  Pop $R8
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_UNINST_DIR", i 0)'
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_UNINST_MODE", i 0)'
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_UNINST_EXPECTED_ID", i 0)'
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_UNINST_SNAPSHOT_FILE", i 0)'
  _guard_done_${tag}:
!macroend

!macro _extractGuardIdentity tag outReg okLabel failLabel
  StrCpy ${outReg} ""
  StrCmp $R9 "0" 0 ${failLabel}
  StrCpy $0 $R8 9
  StrCmp $0 "OK:CHECK:" 0 ${failLabel}
  StrCpy $1 $R8 1 35
  StrCmp $1 ":" 0 ${failLabel}
  StrCpy ${outReg} $R8 26 9
  StrLen $2 ${outReg}
  IntCmp $2 26 ${okLabel} ${failLabel} ${failLabel}
!macroend

!macro customUnInstall
  IfSilent skip_data_cleanup

  ; Materialize the auditable PowerShell cleanup guard into $PLUGINSDIR
  !insertmacro _writeUninstallGuardScript

  ; Parse configured custom dataDir from local-config.json (validated by guard before prompting)
  StrCpy $R0 ""
  IfFileExists "$APPDATA\jiushililu\local-config.json" 0 _after_read_config
  nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "& { try { $$cfg = Join-Path (Join-Path $$env:APPDATA 'jiushililu') 'local-config.json'; $$it = Get-Item -LiteralPath $$cfg -Force -ErrorAction Stop; if (($$it.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { exit 1 }; $$c = [System.IO.File]::ReadAllText($$cfg, [System.Text.Encoding]::UTF8) | ConvertFrom-Json; if ($$c.dataDir -is [string] -and $$c.dataDir.Trim()) { $$raw = $$c.dataDir.Trim(); if ($$raw -match '^[A-Za-z]:[\\/]' -and -not $$raw.StartsWith([string][char]92 + [char]92)) { $$p = [System.IO.Path]::GetFullPath($$raw).TrimEnd([char]92); if ($$p -match '^[A-Za-z]:\\.+') { [Console]::Out.Write($$p) } } } } catch {} }"`
  Pop $R9
  Pop $R0
  StrCmp $R9 "0" +2
  StrCpy $R0 ""

  _after_read_config:
  ; Pre-confirmation S08 + S09 validation and Win32 kernel directory & top-level item identity binding
  StrCpy $R4 "0"
  StrCpy $R2 ""
  !insertmacro _invokeUninstallGuard "check_appdata" "check" "$APPDATA\jiushililu" "" "$PLUGINSDIR\jsll-snap-appdata.json"
  !insertmacro _extractGuardIdentity "appdata" $R2 _appdata_check_ok _check_custom_dir
  _appdata_check_ok:
  StrCpy $R4 "1"

  _check_custom_dir:
  StrCpy $R5 "0"
  StrCpy $R3 ""
  StrCmp $R0 "" _decide_prompt
  StrCmp $R0 "$APPDATA\jiushililu" _clear_dup_custom
  !insertmacro _invokeUninstallGuard "check_custom" "check" "$R0" "" "$PLUGINSDIR\jsll-snap-custom.json"
  !insertmacro _extractGuardIdentity "custom" $R3 _custom_check_ok _clear_invalid_custom
  _custom_check_ok:
  StrCmp $R4 "1" 0 _custom_distinct_ok
  StrCmp $R2 $R3 _clear_dup_custom
  _custom_distinct_ok:
  StrCpy $R5 "1"
  Goto _decide_prompt

  _clear_dup_custom:
  _clear_invalid_custom:
  StrCpy $R0 ""
  StrCpy $R3 ""

  _decide_prompt:
  StrCmp $R4 "1" _has_appdata_dir
  StrCmp $R5 "1" _prompt_custom_only
  Goto skip_data_cleanup

  _has_appdata_dir:
  StrCmp $R5 "1" _prompt_both
  Goto _prompt_default_only

  _prompt_both:
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时清理以下用户数据目录中的应用数据？$\r$\n- 默认配置目录：$APPDATA\jiushililu$\r$\n- 自定义数据目录：$R0$\r$\n$\r$\n仅清理九十里路已确认归属的应用子目录与配置文件；选「否」将完整保留您的历史会话与配置。" IDYES confirm_data_cleanup
  Goto skip_data_cleanup

  _prompt_default_only:
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时清理以下用户数据目录中的应用数据？$\r$\n- $APPDATA\jiushililu$\r$\n$\r$\n仅清理九十里路已确认归属的应用子目录与配置文件；选「否」将完整保留您的历史会话与配置。" IDYES confirm_data_cleanup
  Goto skip_data_cleanup

  _prompt_custom_only:
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时清理以下用户数据目录中的应用数据？$\r$\n- 自定义数据目录：$R0$\r$\n$\r$\n仅清理九十里路已确认归属的应用子目录与配置文件；选「否」将完整保留您的历史会话与配置。" IDYES confirm_data_cleanup
  Goto skip_data_cleanup

  confirm_data_cleanup:
  StrCmp $R4 "1" 0 _clean_custom_dir
  !insertmacro _invokeUninstallGuard "clean_appdata" "clean" "$APPDATA\jiushililu" "$R2" "$PLUGINSDIR\jsll-snap-appdata.json"
  StrCmp $R9 "0" +2
    DetailPrint "Warning: appdata cleanup exited with code $R9"
  _clean_custom_dir:
  StrCmp $R5 "1" 0 skip_data_cleanup
  !insertmacro _invokeUninstallGuard "clean_custom" "clean" "$R0" "$R3" "$PLUGINSDIR\jsll-snap-custom.json"
  StrCmp $R9 "0" +2
    DetailPrint "Warning: custom data cleanup exited with code $R9"

  skip_data_cleanup:
  ; 交互卸载与 /S 静默卸载（含覆装前的旧版卸载）都会走到这里：
  ; 幂等移除安装目录，避免用户 PATH 残留已删除的失效命令。
  !insertmacro _writePathScript
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_PATH_DIR", t "$INSTDIR")'
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\jsll-path.ps1" -Mode remove'
  Pop $0
  Pop $1
  StrCmp $0 "0" +2
    DetailPrint "Warning: user PATH cleanup exited with code $0"
  System::Call 'Kernel32::SetEnvironmentVariable(t "JSLL_PATH_DIR", i 0)'
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
