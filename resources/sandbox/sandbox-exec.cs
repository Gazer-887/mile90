// jsll-sandbox-exec.exe — Windows native sandbox launcher for Jiushililu.
//
// 设计要点（实证口径，勿凭想象改）：
// 1. 本文件用系统自带 .NET Framework 4.0 csc.exe（C# 5）编译，语言特性不得越过 C# 5：
//    禁止 `?.`、字符串插值 `$"..."`、表达式体成员、nameof、元组与 default 字面量。
// 2. CLI 参数在启动目标程序前解析完毕：--mode / --allow-write(-b64) / --cwd(-b64)
//    / --exe-b64 / --cmdline-b64 / -- 之后的原样命令行。b64 路径保证 Win32 引号零损耗。
// 3. sandbox 模式：为每个 --allow-write 目录补一条本沙箱 SID 的 Modify 可继承 ACE，
//    再用 CreateRestrictedToken(WRITE_RESTRICTED) 创建受限令牌，把 High/System 完整性
//    调到 Medium（绝不低于 Medium、绝不创建 Low/AppContainer 令牌），随后
//    CreateProcessAsUserW(..., bInheritHandles=true) 启动目标。
// 4. direct-job 模式：不限制写 ACL，但仍用 Job Object 兜住整棵进程树。
// 5. 两种模式都：CREATE_SUSPENDED 先入 Job，再 ResumeThread，WaitForSingleObject(INFINITE)
//    等目标退出，GetExitCodeProcess 原样回传退出码；Job 关闭即按
//    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE 清掉余下进程树。

using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

internal static class SandboxExec
{
    // 退出码分组：64/65 用法与参数错误；70 Job/进程创建失败；72 ACL 失败；73 令牌失败；74 完整性失败。
    private const int ExitUsage = 64;
    private const int ExitArgs = 65;
    private const int ExitJob = 70;
    private const int ExitAcl = 72;
    private const int ExitToken = 73;
    private const int ExitIntegrity = 74;

    // 专用于本沙箱的确定性限制 SID：不属于 Users/Everyone，正常用户令牌不会携带它。
    private const string SandboxSid = "S-1-9-90-1";
    private const string EveryoneSid = "S-1-1-0";
    private const string RestrictedSid = "S-1-5-12";
    private const string MediumIntegritySid = "S-1-16-8192";

    // MSYS/Git Bash 启动时在 \BaseNamedObjects 创建共享内存目录；WRITE_RESTRICTED 的写检查只认
    // restricting SID，而 BNO 的 DACL 只对 INTERACTIVE 组授予 Create 权限。补充这一兼容性
    // restricting SID（INTERACTIVE，非 Users/Everyone），仅用于让 Git Bash 能在沙箱内启动。
    private const string InteractiveSid = "S-1-5-4";
    private const int TokenLogonSid = 28;

    private const uint TOKEN_ASSIGN_PRIMARY = 0x0001;
    private const uint TOKEN_DUPLICATE = 0x0002;
    private const uint TOKEN_QUERY = 0x0008;
    private const uint WRITE_RESTRICTED = 0x00000008;

    private const int TokenDefaultDacl = 6;
    private const int TokenIntegrityLevel = 25;
    private const uint GENERIC_ALL = 0x10000000;
    private const uint TOKEN_ADJUST_DEFAULT = 0x00000080;
    private const uint SE_GROUP_INTEGRITY = 0x00000020;
    private const int SECURITY_MANDATORY_HIGH_RID = 0x00003000;

    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const int JobObjectExtendedLimitInformation = 9;

    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;

    private const int STARTF_USESTDHANDLES = 0x00000100;
    private const uint HANDLE_FLAG_INHERIT = 0x00000001;
    private const uint INFINITE = 0xFFFFFFFF;

    private const int STD_INPUT_HANDLE = -10;
    private const int STD_OUTPUT_HANDLE = -11;
    private const int STD_ERROR_HANDLE = -12;

    // 窗口站/桌面对象访问权：受限令牌的 restricting SID 必须在这些对象上也有写权限，
    // 否则 user32 初始化读不到窗口站，控制台目标会在 DLL 初始化阶段以 0xC0000142 失败。
    private const int SE_WINDOW_OBJECT = 7;
    private const uint DACL_SECURITY_INFORMATION = 0x00000004;
    private const uint GRANT_ACCESS = 1;
    private const uint NO_INHERITANCE = 0;
    private const uint NO_MULTIPLE_TRUSTEE = 0;
    private const uint TRUSTEE_IS_SID = 0;
    private const uint TRUSTEE_IS_UNKNOWN = 0;
    private const uint WINSTA_ALL_ACCESS = 0x000F037F;
    private const uint DESKTOP_ALL_ACCESS = 0x000F01FF;

    private static readonly IntPtr InvalidHandle = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)]
    private struct SID_AND_ATTRIBUTES
    {
        public IntPtr Sid;
        public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_MANDATORY_LABEL
    {
        public SID_AND_ATTRIBUTES Label;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TRUSTEE
    {
        public IntPtr pMultipleTrustee;
        public uint MultipleTrusteeOperation;
        public uint TrusteeForm;
        public uint TrusteeType;
        public IntPtr ptstrName;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct EXPLICIT_ACCESS
    {
        public uint grfAccessPermissions;
        public uint grfAccessMode;
        public uint grfInheritance;
        public TRUSTEE Trustee;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_DEFAULT_DACL
    {
        public IntPtr DefaultDacl;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetFileType(IntPtr hFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr LocalFree(IntPtr hMem);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateRestrictedToken(
        IntPtr ExistingTokenHandle,
        uint Flags,
        uint DisableSidCount,
        IntPtr SidsToDisable,
        uint DeletePrivilegeCount,
        IntPtr PrivilegesToDelete,
        uint RestrictedSidCount,
        SID_AND_ATTRIBUTES[] SidsToRestrict,
        out IntPtr NewTokenHandle);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSidToSid(string StringSid, out IntPtr Sid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern uint GetLengthSid(IntPtr pSid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern IntPtr GetSidSubAuthority(IntPtr pSid, uint nSubAuthority);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern IntPtr GetSidSubAuthorityCount(IntPtr pSid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(
        IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation,
        int TokenInformationLength, out int ReturnLength);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetTokenInformation(
        IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation, int TokenInformationLength);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessAsUserW(
        IntPtr hToken,
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetProcessWindowStation();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetThreadDesktop(uint dwThreadId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetCurrentThreadId();

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern uint GetSecurityInfo(
        IntPtr handle,
        int objectType,
        uint securityInfo,
        out IntPtr ppsidOwner,
        out IntPtr ppsidGroup,
        out IntPtr ppDacl,
        out IntPtr ppSacl,
        out IntPtr ppSecurityDescriptor);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint SetEntriesInAclW(
        uint cCountOfExplicitEntries,
        ref EXPLICIT_ACCESS pListOfExplicitEntries,
        IntPtr OldAcl,
        out IntPtr NewAcl);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint SetEntriesInAclW(
        uint cCountOfExplicitEntries,
        [In] EXPLICIT_ACCESS[] pListOfExplicitEntries,
        IntPtr OldAcl,
        out IntPtr NewAcl);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern uint SetSecurityInfo(
        IntPtr handle,
        int objectType,
        uint securityInfo,
        IntPtr psidOwner,
        IntPtr psidGroup,
        IntPtr pDacl,
        IntPtr pSacl);

    private static int Main(string[] args)
    {
        string mode = "sandbox";
        List<string> allowWrite = new List<string>();
        string cwd = null;
        string exe = null;
        string cmdline = null;
        bool sawDoubleDash = false;

        int index = 0;
        while (index < args.Length)
        {
            string arg = args[index];
            if (arg == "--")
            {
                sawDoubleDash = true;
                index++;
                if (index >= args.Length)
                {
                    return Usage("missing executable after --");
                }
                exe = args[index];
                index++;
                StringBuilder raw = new StringBuilder();
                for (; index < args.Length; index++)
                {
                    if (raw.Length > 0)
                    {
                        raw.Append(' ');
                    }
                    raw.Append(Quote(args[index]));
                }
                cmdline = raw.Length > 0 ? Quote(exe) + " " + raw.ToString() : Quote(exe);
                break;
            }

            if (arg == "--mode")
            {
                if (!NextValue(args, ref index, out mode)) return Usage("--mode requires a value");
            }
            else if (arg == "--allow-write")
            {
                string dir;
                if (!NextValue(args, ref index, out dir)) return Usage("--allow-write requires a value");
                allowWrite.Add(dir);
            }
            else if (arg == "--allow-write-b64")
            {
                string encoded;
                if (!NextValue(args, ref index, out encoded)) return Usage("--allow-write-b64 requires a value");
                string dir;
                if (!TryDecode(encoded, out dir)) return Usage("--allow-write-b64 is not valid base64");
                allowWrite.Add(dir);
            }
            else if (arg == "--cwd")
            {
                if (!NextValue(args, ref index, out cwd)) return Usage("--cwd requires a value");
            }
            else if (arg == "--cwd-b64")
            {
                string encoded;
                if (!NextValue(args, ref index, out encoded)) return Usage("--cwd-b64 requires a value");
                if (!TryDecode(encoded, out cwd)) return Usage("--cwd-b64 is not valid base64");
            }
            else if (arg == "--exe")
            {
                if (!NextValue(args, ref index, out exe)) return Usage("--exe requires a value");
            }
            else if (arg == "--exe-b64")
            {
                string encoded;
                if (!NextValue(args, ref index, out encoded)) return Usage("--exe-b64 requires a value");
                if (!TryDecode(encoded, out exe)) return Usage("--exe-b64 is not valid base64");
            }
            else if (arg == "--cmdline")
            {
                if (!NextValue(args, ref index, out cmdline)) return Usage("--cmdline requires a value");
            }
            else if (arg == "--cmdline-b64")
            {
                string encoded;
                if (!NextValue(args, ref index, out encoded)) return Usage("--cmdline-b64 requires a value");
                if (!TryDecode(encoded, out cmdline)) return Usage("--cmdline-b64 is not valid base64");
            }
            else if (arg == "--help" || arg == "-h" || arg == "/?")
            {
                PrintUsage();
                return 0;
            }
            else
            {
                return Usage("unknown argument: " + arg);
            }

            index++;
        }

        if (!sawDoubleDash && exe == null)
        {
            return Usage("missing executable: pass --exe-b64 or -- <exe>");
        }
        if (cmdline == null)
        {
            cmdline = Quote(exe);
        }
        if (mode != "sandbox" && mode != "direct-job")
        {
            return Usage("unsupported mode: " + mode + " (expected sandbox or direct-job)");
        }
        if (cwd == null || cwd.Length == 0)
        {
            cwd = Environment.CurrentDirectory;
        }
        if (!Directory.Exists(cwd))
        {
            Console.Error.WriteLine("[jsll-sandbox] working directory does not exist: " + cwd);
            return ExitArgs;
        }

        IntPtr envBlock = IntPtr.Zero;
        try
        {
            envBlock = BuildEnvironmentBlock();
            if (mode == "direct-job")
            {
                return RunProcess(IntPtr.Zero, exe, cmdline, cwd, envBlock);
            }

            IntPtr sandboxSid = IntPtr.Zero;
            try
            {
                if (!ConvertStringSidToSid(SandboxSid, out sandboxSid))
                {
                    Console.Error.WriteLine("[jsll-sandbox] failed to build sandbox SID: " + LastError());
                    return ExitToken;
                }
                if (allowWrite.Count == 0)
                {
                    Console.Error.WriteLine("[jsll-sandbox] sandbox mode needs at least one --allow-write directory");
                    return ExitAcl;
                }
                for (int i = 0; i < allowWrite.Count; i++)
                {
                    if (!EnsureWriteAcl(allowWrite[i], sandboxSid))
                    {
                        return ExitAcl;
                    }
                }
                if (!GrantSandboxUiAccess(sandboxSid))
                {
                    return ExitToken;
                }
            }
            finally
            {
                if (sandboxSid != IntPtr.Zero)
                {
                    LocalFree(sandboxSid);
                }
            }

            IntPtr restrictedToken = IntPtr.Zero;
            try
            {
                restrictedToken = CreateSandboxToken();
                if (restrictedToken == IntPtr.Zero)
                {
                    return ExitToken;
                }
                if (!EnsureMediumIntegrity(restrictedToken))
                {
                    return ExitIntegrity;
                }
                return RunProcess(restrictedToken, exe, cmdline, cwd, envBlock);
            }
            finally
            {
                if (restrictedToken != IntPtr.Zero)
                {
                    CloseHandle(restrictedToken);
                }
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("[jsll-sandbox] unexpected failure: " + error.Message);
            return ExitJob;
        }
        finally
        {
            if (envBlock != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(envBlock);
            }
        }
    }

    // 给进程窗口站与线程桌面补本沙箱 SID 的 Allow ACE。WRITE_RESTRICTED 令牌对这两个
    // 对象发起的写访问同样要走 restricting SID 检查，缺 ACE 时控制台目标直接 0xC0000142。
    private static bool GrantSandboxUiAccess(IntPtr sandboxSid)
    {
        IntPtr windowStation = GetProcessWindowStation();
        IntPtr desktop = GetThreadDesktop(GetCurrentThreadId());
        if (windowStation == IntPtr.Zero || desktop == IntPtr.Zero)
        {
            Console.Error.WriteLine("[jsll-sandbox] UI object handle failure: " + LastError());
            return false;
        }
        IntPtr interactiveSid = IntPtr.Zero;
        try
        {
            if (!ConvertStringSidToSid(InteractiveSid, out interactiveSid))
            {
                Console.Error.WriteLine("[jsll-sandbox] ConvertStringSidToSid(interactive) failed: " + LastError());
                return false;
            }
            if (!AddSidToObjectDacl(windowStation, SE_WINDOW_OBJECT, sandboxSid, WINSTA_ALL_ACCESS)
                || !AddSidToObjectDacl(windowStation, SE_WINDOW_OBJECT, interactiveSid, WINSTA_ALL_ACCESS))
            {
                Console.Error.WriteLine("[jsll-sandbox] window station ACL failure: " + LastError());
                return false;
            }
            if (!AddSidToObjectDacl(desktop, SE_WINDOW_OBJECT, sandboxSid, DESKTOP_ALL_ACCESS)
                || !AddSidToObjectDacl(desktop, SE_WINDOW_OBJECT, interactiveSid, DESKTOP_ALL_ACCESS))
            {
                Console.Error.WriteLine("[jsll-sandbox] desktop ACL failure: " + LastError());
                return false;
            }
            return true;
        }
        finally
        {
            if (interactiveSid != IntPtr.Zero)
            {
                LocalFree(interactiveSid);
            }
        }
    }

    private static bool AddSidToObjectDacl(IntPtr handle, int objectType, IntPtr sid, uint accessMask)
    {
        IntPtr owner = IntPtr.Zero;
        IntPtr group = IntPtr.Zero;
        IntPtr dacl = IntPtr.Zero;
        IntPtr sacl = IntPtr.Zero;
        IntPtr descriptor = IntPtr.Zero;
        uint result = GetSecurityInfo(handle, objectType, DACL_SECURITY_INFORMATION,
            out owner, out group, out dacl, out sacl, out descriptor);
        if (result != 0)
        {
            Marshal.ThrowExceptionForHR(unchecked((int)result));
            return false;
        }
        try
        {
            EXPLICIT_ACCESS entry = new EXPLICIT_ACCESS();
            entry.grfAccessPermissions = accessMask;
            entry.grfAccessMode = GRANT_ACCESS;
            entry.grfInheritance = NO_INHERITANCE;
            entry.Trustee.pMultipleTrustee = IntPtr.Zero;
            entry.Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
            entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
            entry.Trustee.ptstrName = sid;
            IntPtr newAcl = IntPtr.Zero;
            result = SetEntriesInAclW(1, ref entry, dacl, out newAcl);
            if (result != 0)
            {
                Marshal.ThrowExceptionForHR(unchecked((int)result));
                return false;
            }
            try
            {
                result = SetSecurityInfo(handle, objectType, DACL_SECURITY_INFORMATION,
                    IntPtr.Zero, IntPtr.Zero, newAcl, IntPtr.Zero);
                if (result != 0)
                {
                    Marshal.ThrowExceptionForHR(unchecked((int)result));
                    return false;
                }
                return true;
            }
            finally
            {
                LocalFree(newAcl);
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("[jsll-sandbox] object DACL failure: " + error.GetType().Name + ": " + error.Message);
            return false;
        }
        finally
        {
            if (descriptor != IntPtr.Zero)
            {
                LocalFree(descriptor);
            }
        }
    }

    private static bool NextValue(string[] args, ref int index, out string value)
    {
        index++;
        if (index >= args.Length)
        {
            value = null;
            return false;
        }
        value = args[index];
        return true;
    }

    private static bool TryDecode(string encoded, out string value)
    {
        try
        {
            value = Encoding.UTF8.GetString(Convert.FromBase64String(encoded));
            return true;
        }
        catch (FormatException)
        {
            value = null;
            return false;
        }
    }

    private static int Usage(string message)
    {
        Console.Error.WriteLine("[jsll-sandbox] " + message);
        PrintUsage();
        return ExitUsage;
    }

    private static void PrintUsage()
    {
        Console.Error.WriteLine(
            "usage: jsll-sandbox-exec.exe --mode sandbox|direct-job " +
            "[--allow-write <dir>]... [--allow-write-b64 <b64>]... " +
            "[--cwd <dir> | --cwd-b64 <b64>] " +
            "[--exe-b64 <b64> --cmdline-b64 <b64>] | -- <exe> <raw command line>");
    }

    private static string LastError()
    {
        int code = Marshal.GetLastWin32Error();
        return "win32=" + code + " (" + new Win32Exception(code).Message + ")";
    }

    // Win32 MSVCRT 参数引号规则：只给需要引号的参数加引号，反斜杠仅在引号前及结尾加倍。
    private static string Quote(string value)
    {
        if (value == null || value.Length == 0)
        {
            return "\"\"";
        }
        bool needQuote = false;
        for (int i = 0; i < value.Length; i++)
        {
            char ch = value[i];
            if (ch == ' ' || ch == '\t' || ch == '"')
            {
                needQuote = true;
                break;
            }
        }
        if (!needQuote)
        {
            return value;
        }
        StringBuilder result = new StringBuilder();
        result.Append('"');
        int backslashes = 0;
        for (int i = 0; i < value.Length; i++)
        {
            char ch = value[i];
            if (ch == '\\')
            {
                backslashes++;
                continue;
            }
            if (ch == '"')
            {
                result.Append('\\', backslashes * 2 + 1);
                result.Append('"');
                backslashes = 0;
                continue;
            }
            if (backslashes > 0)
            {
                result.Append('\\', backslashes);
                backslashes = 0;
            }
            result.Append(ch);
        }
        if (backslashes > 0)
        {
            result.Append('\\', backslashes * 2);
        }
        result.Append('"');
        return result.ToString();
    }

    // 环境块：排序后的 KEY=VALUE\0 序列，双 NUL 结尾；用 helper 自己的环境（Node spawn 已注入目标 env）。
    private static IntPtr BuildEnvironmentBlock()
    {
        IDictionary variables = Environment.GetEnvironmentVariables();
        List<string> entries = new List<string>();
        foreach (DictionaryEntry entry in variables)
        {
            string key = entry.Key as string;
            if (key == null || key.Length == 0 || key[0] == '=')
            {
                continue;
            }
            entries.Add(key + "=" + Convert.ToString(entry.Value));
        }
        entries.Sort(StringComparer.OrdinalIgnoreCase);
        StringBuilder block = new StringBuilder();
        for (int i = 0; i < entries.Count; i++)
        {
            block.Append(entries[i]);
            block.Append('\0');
        }
        block.Append('\0');
        return Marshal.StringToHGlobalUni(block.ToString());
    }

    // ACL：只补本沙箱 SID 的 Modify 可继承 ACE；已有等价 ACE 时跳过（避免大仓递归遍历）。
    // SetAccessControl 会按 NTFS 继承规则把新 ACE 传播到既有子项（已实证），无需递归改子项。
    private static bool EnsureWriteAcl(string dir, IntPtr sandboxSid)
    {
        if (dir == null || dir.Length == 0 || !Directory.Exists(dir))
        {
            Console.Error.WriteLine("[jsll-sandbox] allow-write directory does not exist: " + dir);
            return false;
        }
        try
        {
            SecurityIdentifier sid = new SecurityIdentifier(sandboxSid);
            DirectoryInfo info = new DirectoryInfo(dir);
            if ((info.Attributes & FileAttributes.ReparsePoint) != 0)
            {
                Console.Error.WriteLine("[jsll-sandbox] refusing to ACL reparse point: " + dir);
                return false;
            }
            DirectorySecurity security = info.GetAccessControl(AccessControlSections.Access);
            bool hasAce = false;
            AuthorizationRuleCollection rules = security.GetAccessRules(true, true, typeof(SecurityIdentifier));
            for (int i = 0; i < rules.Count; i++)
            {
                FileSystemAccessRule rule = rules[i] as FileSystemAccessRule;
                if (rule == null || rule.AccessControlType != AccessControlType.Allow)
                {
                    continue;
                }
                if (!rule.IdentityReference.Equals(sid))
                {
                    continue;
                }
                bool grantsModify = (rule.FileSystemRights & FileSystemRights.Modify) == FileSystemRights.Modify;
                bool inherits = (rule.InheritanceFlags & InheritanceFlags.ContainerInherit) != 0
                    && (rule.InheritanceFlags & InheritanceFlags.ObjectInherit) != 0;
                if (grantsModify && inherits)
                {
                    hasAce = true;
                    break;
                }
            }
            if (hasAce)
            {
                return true;
            }
            security.AddAccessRule(new FileSystemAccessRule(
                sid,
                FileSystemRights.Modify,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None,
                AccessControlType.Allow));
            info.SetAccessControl(security);
            return true;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("[jsll-sandbox] ACL failure on " + dir + ": " + error.GetType().Name + ": " + error.Message);
            return false;
        }
    }

    // 受限令牌：当前主令牌 + 本沙箱 SID 放入 restricting SIDs，WRITE_RESTRICTED 只把限制用于写访问检查。
    private static string ResolveExecutablePath(string exe)
    {
        if (string.IsNullOrEmpty(exe))
        {
            return exe;
        }
        if (Path.IsPathRooted(exe) || exe.IndexOf('\\') >= 0 || exe.IndexOf('/') >= 0)
        {
            return exe;
        }
        string[] exts = File.Exists(exe) ? new string[] { "" } : GetPathextCandidates(exe);
        string sysDir = Environment.SystemDirectory;
        string[] priorityDirs = new string[] {
            Path.Combine(sysDir, "WindowsPowerShell\\v1.0"),
            sysDir
        };
        foreach (string dir in priorityDirs)
        {
            foreach (string ext in exts)
            {
                string candidate = Path.Combine(dir, exe + ext);
                if (File.Exists(candidate))
                {
                    return candidate;
                }
            }
        }
        string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string rawDir in pathEnv.Split(';'))
        {
            string dir = rawDir.Trim().Trim('"');
            if (dir.Length == 0)
            {
                continue;
            }
            foreach (string ext in exts)
            {
                try
                {
                    string candidate = Path.Combine(dir, exe + ext);
                    if (File.Exists(candidate))
                    {
                        return candidate;
                    }
                }
                catch
                {
                }
            }
        }
        return exe;
    }

    private static string[] GetPathextCandidates(string exe)
    {
        if (Path.HasExtension(exe))
        {
            return new string[] { "" };
        }
        string raw = Environment.GetEnvironmentVariable("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD";
        string[] parts = raw.Split(';');
        List<string> list = new List<string>();
        foreach (string p in parts)
        {
            string t = p.Trim();
            if (t.Length > 0)
            {
                list.Add(t);
            }
        }
        if (list.Count == 0)
        {
            list.Add(".EXE");
        }
        return list.ToArray();
    }

    private static IntPtr FindLogonSidBuffer(IntPtr token, out IntPtr logonSid)
    {
        logonSid = IntPtr.Zero;
        int needed = 0;
        // TokenLogonSid (28) directly returns the session Logon SID (S-1-5-5-X-Y) in a TOKEN_GROUPS buffer.
        GetTokenInformation(token, TokenLogonSid, IntPtr.Zero, 0, out needed);
        if (needed > 0)
        {
            IntPtr logonBuf = Marshal.AllocHGlobal(needed);
            if (GetTokenInformation(token, TokenLogonSid, logonBuf, needed, out needed))
            {
                int count = Marshal.ReadInt32(logonBuf, 0);
                if (count >= 1)
                {
                    IntPtr entryPtr = new IntPtr(logonBuf.ToInt64() + IntPtr.Size);
                    SID_AND_ATTRIBUTES item = (SID_AND_ATTRIBUTES)Marshal.PtrToStructure(entryPtr, typeof(SID_AND_ATTRIBUTES));
                    if (item.Sid != IntPtr.Zero)
                    {
                        logonSid = item.Sid;
                        return logonBuf;
                    }
                }
            }
            Marshal.FreeHGlobal(logonBuf);
        }
        needed = 0;
        GetTokenInformation(token, 2 /* TokenGroups */, IntPtr.Zero, 0, out needed);
        if (needed <= 0)
        {
            return IntPtr.Zero;
        }
        IntPtr buffer = Marshal.AllocHGlobal(needed);
        if (!GetTokenInformation(token, 2 /* TokenGroups */, buffer, needed, out needed))
        {
            Marshal.FreeHGlobal(buffer);
            return IntPtr.Zero;
        }
        int groupCount = Marshal.ReadInt32(buffer, 0);
        int entryOffset = IntPtr.Size; // TOKEN_GROUPS: DWORD GroupCount + padding + SID_AND_ATTRIBUTES[]
        int entrySize = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
        for (int i = 0; i < groupCount; i++)
        {
            IntPtr entryPtr = new IntPtr(buffer.ToInt64() + entryOffset + i * entrySize);
            SID_AND_ATTRIBUTES item = (SID_AND_ATTRIBUTES)Marshal.PtrToStructure(entryPtr, typeof(SID_AND_ATTRIBUTES));
            if ((item.Attributes & 0xC0000000u) == 0xC0000000u && item.Sid != IntPtr.Zero)
            {
                logonSid = item.Sid;
                return buffer;
            }
        }
        Marshal.FreeHGlobal(buffer);
        return IntPtr.Zero;
    }

    private static IntPtr CreateSandboxToken()
    {
        IntPtr currentToken = IntPtr.Zero;
        IntPtr sandboxSid = IntPtr.Zero;
        IntPtr everyoneSid = IntPtr.Zero;
        IntPtr restrictedSid = IntPtr.Zero;
        IntPtr interactiveSid = IntPtr.Zero;
        IntPtr logonGroupsBuffer = IntPtr.Zero;
        IntPtr logonSid = IntPtr.Zero;
        try
        {
            uint access = TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT;
            if (!OpenProcessToken(GetCurrentProcess(), access, out currentToken))
            {
                Console.Error.WriteLine("[jsll-sandbox] OpenProcessToken failed: " + LastError());
                return IntPtr.Zero;
            }
            if (!ConvertStringSidToSid(SandboxSid, out sandboxSid))
            {
                Console.Error.WriteLine("[jsll-sandbox] ConvertStringSidToSid failed: " + LastError());
                return IntPtr.Zero;
            }
            if (!ConvertStringSidToSid(EveryoneSid, out everyoneSid))
            {
                Console.Error.WriteLine("[jsll-sandbox] ConvertStringSidToSid(everyone) failed: " + LastError());
                return IntPtr.Zero;
            }
            if (!ConvertStringSidToSid(RestrictedSid, out restrictedSid))
            {
                Console.Error.WriteLine("[jsll-sandbox] ConvertStringSidToSid(restricted) failed: " + LastError());
                return IntPtr.Zero;
            }
            if (!ConvertStringSidToSid(InteractiveSid, out interactiveSid))
            {
                Console.Error.WriteLine("[jsll-sandbox] ConvertStringSidToSid(interactive) failed: " + LastError());
                return IntPtr.Zero;
            }
            logonGroupsBuffer = FindLogonSidBuffer(currentToken, out logonSid);
            int sidCount = logonSid != IntPtr.Zero ? 5 : 4;
            SID_AND_ATTRIBUTES[] restrictions = new SID_AND_ATTRIBUTES[sidCount];
            restrictions[0].Sid = sandboxSid;
            restrictions[0].Attributes = 0;
            restrictions[1].Sid = everyoneSid;
            restrictions[1].Attributes = 0;
            restrictions[2].Sid = restrictedSid;
            restrictions[2].Attributes = 0;
            restrictions[3].Sid = interactiveSid;
            restrictions[3].Attributes = 0;
            if (logonSid != IntPtr.Zero)
            {
                restrictions[4].Sid = logonSid;
                restrictions[4].Attributes = 0;
            }
            IntPtr restricted = IntPtr.Zero;
            if (!CreateRestrictedToken(
                currentToken, WRITE_RESTRICTED, 0, IntPtr.Zero, 0, IntPtr.Zero, (uint)sidCount, restrictions, out restricted))
            {
                Console.Error.WriteLine("[jsll-sandbox] CreateRestrictedToken failed: " + LastError());
                return IntPtr.Zero;
            }
            IntPtr[] daclSids = new IntPtr[sidCount];
            daclSids[0] = sandboxSid;
            daclSids[1] = everyoneSid;
            daclSids[2] = restrictedSid;
            daclSids[3] = interactiveSid;
            if (logonSid != IntPtr.Zero)
            {
                daclSids[4] = logonSid;
            }
            if (!SetSandboxDefaultDacl(restricted, daclSids))
            {
                Console.Error.WriteLine("[jsll-sandbox] SetTokenInformation(default DACL) failed: " + LastError());
                CloseHandle(restricted);
                return IntPtr.Zero;
            }
            return restricted;
        }
        finally
        {
            if (logonGroupsBuffer != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(logonGroupsBuffer);
            }
            if (interactiveSid != IntPtr.Zero)
            {
                LocalFree(interactiveSid);
            }
            if (restrictedSid != IntPtr.Zero)
            {
                LocalFree(restrictedSid);
            }
            if (everyoneSid != IntPtr.Zero)
            {
                LocalFree(everyoneSid);
            }
            if (sandboxSid != IntPtr.Zero)
            {
                LocalFree(sandboxSid);
            }
            if (currentToken != IntPtr.Zero)
            {
                CloseHandle(currentToken);
            }
        }
    }

    // 受限令牌的默认 DACL 必须包含本沙箱 SID：子进程为自身创建的内核对象会套用该默认 DACL，
    // 缺此 ACE 时受限令牌连自己的对象都拿不到写权限，控制台目标在 DLL 初始化阶段直接 0xC0000142。
    private static bool SetSandboxDefaultDacl(IntPtr token, IntPtr[] sandboxSids)
    {
        int bufferSize = 4096;
        IntPtr buffer = Marshal.AllocHGlobal(bufferSize);
        try
        {
            for (int i = 0; i < bufferSize; i++)
            {
                Marshal.WriteByte(buffer, i, 0);
            }
            int returnLength;
            if (!GetTokenInformation(token, TokenDefaultDacl, buffer, bufferSize, out returnLength))
            {
                return false;
            }
            TOKEN_DEFAULT_DACL current = (TOKEN_DEFAULT_DACL)Marshal.PtrToStructure(buffer, typeof(TOKEN_DEFAULT_DACL));
            EXPLICIT_ACCESS[] entries = new EXPLICIT_ACCESS[sandboxSids.Length];
            for (int i = 0; i < sandboxSids.Length; i++)
            {
                entries[i].grfAccessPermissions = GENERIC_ALL;
                entries[i].grfAccessMode = GRANT_ACCESS;
                entries[i].grfInheritance = NO_INHERITANCE;
                entries[i].Trustee.pMultipleTrustee = IntPtr.Zero;
                entries[i].Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
                entries[i].Trustee.TrusteeForm = TRUSTEE_IS_SID;
                entries[i].Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
                entries[i].Trustee.ptstrName = sandboxSids[i];
            }
            IntPtr newAcl = IntPtr.Zero;
            uint result = SetEntriesInAclW((uint)entries.Length, entries, current.DefaultDacl, out newAcl);
            if (result != 0)
            {
                Marshal.ThrowExceptionForHR(unchecked((int)result));
                return false;
            }
            try
            {
                TOKEN_DEFAULT_DACL updated = new TOKEN_DEFAULT_DACL();
                updated.DefaultDacl = newAcl;
                IntPtr label = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(TOKEN_DEFAULT_DACL)));
                try
                {
                    Marshal.StructureToPtr(updated, label, false);
                    return SetTokenInformation(token, TokenDefaultDacl, label, Marshal.SizeOf(typeof(TOKEN_DEFAULT_DACL)));
                }
                finally
                {
                    Marshal.FreeHGlobal(label);
                }
            }
            finally
            {
                LocalFree(newAcl);
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("[jsll-sandbox] default DACL failure: " + error.GetType().Name + ": " + error.Message);
            return false;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    // 查询受限令牌完整性；仅在 High/System（>= 0x3000）时下调到 Medium。当前已是 Medium/Low 则保持不动。
    private static bool EnsureMediumIntegrity(IntPtr token)
    {
        int rid = QueryIntegrityRid(token);
        if (rid < SECURITY_MANDATORY_HIGH_RID)
        {
            return true;
        }
        IntPtr mediumSid = IntPtr.Zero;
        try
        {
            if (!ConvertStringSidToSid(MediumIntegritySid, out mediumSid))
            {
                Console.Error.WriteLine("[jsll-sandbox] ConvertStringSidToSid(medium) failed: " + LastError());
                return false;
            }
            int sidLength = (int)GetLengthSid(mediumSid);
            int labelLength = Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL)) + sidLength;
            IntPtr buffer = Marshal.AllocHGlobal(labelLength);
            try
            {
                for (int i = 0; i < labelLength; i++)
                {
                    Marshal.WriteByte(buffer, i, 0);
                }
                TOKEN_MANDATORY_LABEL label = new TOKEN_MANDATORY_LABEL();
                label.Label.Sid = mediumSid;
                label.Label.Attributes = SE_GROUP_INTEGRITY;
                Marshal.StructureToPtr(label, buffer, false);
                if (!SetTokenInformation(token, TokenIntegrityLevel, buffer, labelLength))
                {
                    Console.Error.WriteLine("[jsll-sandbox] SetTokenInformation(medium) failed: " + LastError());
                    return false;
                }
                return true;
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }
        finally
        {
            if (mediumSid != IntPtr.Zero)
            {
                LocalFree(mediumSid);
            }
        }
    }

    private static int QueryIntegrityRid(IntPtr token)
    {
        int bufferSize = Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL)) + 64;
        IntPtr buffer = Marshal.AllocHGlobal(bufferSize);
        try
        {
            int returnLength;
            if (!GetTokenInformation(token, TokenIntegrityLevel, buffer, bufferSize, out returnLength))
            {
                return -1;
            }
            TOKEN_MANDATORY_LABEL label = (TOKEN_MANDATORY_LABEL)Marshal.PtrToStructure(buffer, typeof(TOKEN_MANDATORY_LABEL));
            IntPtr countPtr = GetSidSubAuthorityCount(label.Label.Sid);
            if (countPtr == IntPtr.Zero)
            {
                return -1;
            }
            byte count = Marshal.ReadByte(countPtr);
            if (count == 0)
            {
                return -1;
            }
            IntPtr ridPtr = GetSidSubAuthority(label.Label.Sid, (uint)(count - 1));
            if (ridPtr == IntPtr.Zero)
            {
                return -1;
            }
            return Marshal.ReadInt32(ridPtr);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    // Job + 挂起启动 + 入 Job + 恢复 + 等待 + 原样回传退出码。Job 关闭时按 KILL_ON_JOB_CLOSE 清理余下进程树。
    private static int RunProcess(IntPtr token, string exe, string cmdline, string cwd, IntPtr envBlock)
    {
        IntPtr job = CreateJob();
        if (job == IntPtr.Zero)
        {
            return ExitJob;
        }
        PROCESS_INFORMATION process = new PROCESS_INFORMATION();
        try
        {
            STARTUPINFO startup = new STARTUPINFO();
            startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            IntPtr stdin = GetStdHandle(STD_INPUT_HANDLE);
            IntPtr stdout = GetStdHandle(STD_OUTPUT_HANDLE);
            IntPtr stderr = GetStdHandle(STD_ERROR_HANDLE);
            if (IsUsableHandle(stdin) && IsUsableHandle(stdout) && IsUsableHandle(stderr))
            {
                SetHandleInformation(stdin, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
                SetHandleInformation(stdout, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
                SetHandleInformation(stderr, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
                startup.dwFlags = STARTF_USESTDHANDLES;
                startup.hStdInput = stdin;
                startup.hStdOutput = stdout;
                startup.hStdError = stderr;
            }

            uint flags = CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT;
            string resolvedExe = ResolveExecutablePath(exe);
            bool created;
            if (token == IntPtr.Zero)
            {
                created = CreateProcessW(
                    resolvedExe, new StringBuilder(cmdline), IntPtr.Zero, IntPtr.Zero, true, flags, envBlock, cwd,
                    ref startup, out process);
            }
            else
            {
                created = CreateProcessAsUserW(
                    token, resolvedExe, new StringBuilder(cmdline), IntPtr.Zero, IntPtr.Zero, true, flags, envBlock, cwd,
                    ref startup, out process);
            }
            if (!created)
            {
                Console.Error.WriteLine("[jsll-sandbox] CreateProcess failed: " + LastError());
                return ExitJob;
            }

            if (!AssignProcessToJobObject(job, process.hProcess))
            {
                Console.Error.WriteLine("[jsll-sandbox] AssignProcessToJobObject failed: " + LastError());
                TerminateProcess(process.hProcess, 1);
                return ExitJob;
            }

            uint suspendCount = ResumeThread(process.hThread);
            if (suspendCount == 0xFFFFFFFF)
            {
                Console.Error.WriteLine("[jsll-sandbox] ResumeThread failed: " + LastError());
                TerminateProcess(process.hProcess, 1);
                return ExitJob;
            }

            WaitForSingleObject(process.hProcess, INFINITE);
            uint exitCode;
            if (!GetExitCodeProcess(process.hProcess, out exitCode))
            {
                return ExitJob;
            }
            return unchecked((int)exitCode);
        }
        finally
        {
            if (process.hThread != IntPtr.Zero)
            {
                CloseHandle(process.hThread);
            }
            if (process.hProcess != IntPtr.Zero)
            {
                CloseHandle(process.hProcess);
            }
            CloseHandle(job);
        }
    }

    private static bool IsUsableHandle(IntPtr handle)
    {
        return handle != IntPtr.Zero && handle != InvalidHandle;
    }

    private static IntPtr CreateJob()
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero)
        {
            Console.Error.WriteLine("[jsll-sandbox] CreateJobObject failed: " + LastError());
            return IntPtr.Zero;
        }
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr buffer = Marshal.AllocHGlobal(length);
        try
        {
            for (int i = 0; i < length; i++)
            {
                Marshal.WriteByte(buffer, i, 0);
            }
            Marshal.StructureToPtr(info, buffer, false);
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, buffer, (uint)length))
            {
                Console.Error.WriteLine("[jsll-sandbox] SetInformationJobObject failed: " + LastError());
                CloseHandle(job);
                return IntPtr.Zero;
            }
            return job;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }
}