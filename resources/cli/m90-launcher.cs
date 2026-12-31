// 九十里路 CLI 原生启动器（m90.exe / mile90.exe）
// 使命：以 Win32 控制台子系统（IMAGE_SUBSYSTEM_WINDOWS_CUI = 3）启动 Electron-as-Node，
// 并把真实控制台 / 管道 / ConPTY 句柄原样交给子进程。
// 约束：
//   1. 只依赖 .NET Framework 4.0（C# 5），可用系统自带 csc.exe 编译；
//   2. 绝不重定向 stdout / stderr / stdin，否则 TTY、ConPTY 与管道语义会被破坏；
//   3. 用户参数按 Win32 原始命令行逐字节透传，不做二次解析或重新转义；
//   4. Ctrl+C 交给子进程处理，启动器只负责等待并透传退出码。
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;

internal static class Program
{
    private const int ExitElectronNotFound = 66;
    private const int ExitCliEntryNotFound = 67;
    private const uint CtrlCEvent = 0;
    private const uint CtrlBreakEvent = 1;
    private delegate bool ConsoleControlHandler(uint eventType);
    private static readonly AutoResetEvent Interrupt = new AutoResetEvent(false);
    private static readonly ConsoleControlHandler HandleConsoleControl = OnConsoleControl;

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetConsoleCtrlHandler(ConsoleControlHandler handler, bool add);

    private static int Main()
    {
        string baseDir = AppDomain.CurrentDomain.BaseDirectory;

        string electronExe = ResolveElectronExecutable(baseDir);
        if (electronExe == null)
        {
            Console.Error.WriteLine(
                "m90: 未找到九十里路主程序。请先安装应用，或设置 M90_ELECTRON_EXE 指向 Electron 可执行文件。");
            return ExitElectronNotFound;
        }

        string cliEntry = ResolveCliEntry(baseDir);
        if (cliEntry == null)
        {
            Console.Error.WriteLine(
                "m90: 未找到 CLI 入口 out/cli/bin.js。请先运行 npm run build:cli，或设置 M90_CLI_ENTRY。");
            return ExitCliEntryNotFound;
        }

        // 保留用户参数的 Win32 原始拼写：直接从命令行尾部截取，不经过 argv 拆分。
        string userArguments = ExtractUserArguments(Environment.CommandLine);

        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = electronExe;
        psi.Arguments = QuoteArgument(cliEntry) + userArguments;
        psi.UseShellExecute = false;
        // Electron 以纯 Node 模式运行 bin.js；变量只注入子进程，不污染启动器自身环境。
        psi.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
        // 刻意不设置 RedirectStandardOutput / RedirectStandardError / RedirectStandardInput：
        // 让子进程直接继承当前控制台、管道或 ConPTY 句柄，交互与流式输出才能保持原生行为。

        string pipeName = "m90-interrupt-" + Guid.NewGuid().ToString("N");
        psi.EnvironmentVariables["M90_INTERRUPT_PIPE"] = pipeName;
        PipeSecurity security = new PipeSecurity();
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
        {
            security.AddAccessRule(new PipeAccessRule(identity.User, PipeAccessRights.FullControl, AccessControlType.Allow));
        }

        using (NamedPipeServerStream pipe = new NamedPipeServerStream(
            pipeName, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.None, 0, 0, security))
        {
            SetConsoleCtrlHandler(HandleConsoleControl, true);
            // Electron-as-Node 可能在 JS 收到 SIGINT 前被系统结束。让子进程继承忽略 CTRL+C，
            // 再由启动器经独立的本机控制管道转发。三个标准句柄仍直接继承。
            bool childIgnoresCtrlC = SetConsoleCtrlHandler(null, true);
            Process child;
            try
            {
                child = Process.Start(psi);
            }
            catch (Win32Exception ex)
            {
                Console.Error.WriteLine("m90: 启动失败：" + ex.Message);
                return ExitElectronNotFound;
            }
            finally
            {
                if (childIgnoresCtrlC) SetConsoleCtrlHandler(null, false);
            }
            if (child == null)
            {
                Console.Error.WriteLine("m90: 启动失败：Process.Start 未返回子进程句柄。");
                return ExitElectronNotFound;
            }
            Thread relay = new Thread(delegate() { RelayInterrupts(pipe); });
            relay.IsBackground = true;
            relay.Start();
            using (child)
            {
                child.WaitForExit();
                return child.ExitCode;
            }
        }
    }

    private static bool OnConsoleControl(uint eventType)
    {
        if (eventType != CtrlCEvent && eventType != CtrlBreakEvent) return false;
        Interrupt.Set();
        return true;
    }

    private static void RelayInterrupts(NamedPipeServerStream pipe)
    {
        try
        {
            pipe.WaitForConnection();
            while (true)
            {
                Interrupt.WaitOne();
                pipe.WriteByte(1);
                pipe.Flush();
            }
        }
        catch (IOException) { }
        catch (ObjectDisposedException) { }
    }

    private static string ResolveElectronExecutable(string baseDir)
    {
        string overridePath = Environment.GetEnvironmentVariable("M90_ELECTRON_EXE");
        if (!string.IsNullOrEmpty(overridePath) && File.Exists(overridePath))
        {
            return overridePath;
        }

        string sibling = Path.Combine(baseDir, "九十里路.exe");
        return File.Exists(sibling) ? sibling : null;
    }

    private static string ResolveCliEntry(string baseDir)
    {
        string overridePath = Environment.GetEnvironmentVariable("M90_CLI_ENTRY");
        if (!string.IsNullOrEmpty(overridePath) && File.Exists(overridePath))
        {
            return overridePath;
        }

        // 正式安装布局：<install>\resources\app.asar\out\cli\bin.js
        string archive = Path.Combine(baseDir, "resources", "app.asar");
        if (File.Exists(archive))
        {
            // ASAR 内的文件路径由 Electron 解析，Win32 文件系统只能看到归档本身。
            return Path.Combine(archive, "out", "cli", "bin.js");
        }

        // 开发布局：build/cli/m90.exe -> 仓库根 out/cli/bin.js
        string devUp = Path.GetFullPath(Path.Combine(baseDir, "..", "..", "out", "cli", "bin.js"));
        if (File.Exists(devUp))
        {
            return devUp;
        }

        // 兜底：启动器同目录下的 out/cli/bin.js（复制到任意目录时可用）
        string devLocal = Path.Combine(baseDir, "out", "cli", "bin.js");
        if (File.Exists(devLocal))
        {
            return devLocal;
        }

        return null;
    }

    // 按 CommandLineToArgvW 的 argv[0] 规则定位程序名结尾，返回其后原样命令行（含分隔空白）。
    private static string ExtractUserArguments(string commandLine)
    {
        if (string.IsNullOrEmpty(commandLine))
        {
            return string.Empty;
        }

        int index;
        if (commandLine[0] == '"')
        {
            int closeQuote = commandLine.IndexOf('"', 1);
            if (closeQuote < 0)
            {
                return string.Empty;
            }
            index = closeQuote + 1;
        }
        else
        {
            index = 0;
            while (index < commandLine.Length && commandLine[index] != ' ' && commandLine[index] != '\t')
            {
                index++;
            }
        }

        if (index >= commandLine.Length)
        {
            return string.Empty;
        }

        string remainder = commandLine.Substring(index);
        if (remainder.Length > 0 && remainder[0] != ' ' && remainder[0] != '\t')
        {
            remainder = " " + remainder;
        }
        return remainder;
    }

    // Win32 参数引用规则：仅含空白的参数用双引号包裹；反斜杠只在引号前与结尾处加倍。
    private static string QuoteArgument(string value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return "\"\"";
        }

        if (value.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0)
        {
            return value;
        }

        StringBuilder builder = new StringBuilder();
        builder.Append('"');
        int backslashes = 0;
        for (int i = 0; i < value.Length; i++)
        {
            char c = value[i];
            if (c == '\\')
            {
                backslashes++;
                continue;
            }
            if (c == '"')
            {
                builder.Append('\\', backslashes * 2 + 1);
                builder.Append('"');
                backslashes = 0;
                continue;
            }
            if (backslashes > 0)
            {
                builder.Append('\\', backslashes);
                backslashes = 0;
            }
            builder.Append(c);
        }
        if (backslashes > 0)
        {
            builder.Append('\\', backslashes * 2);
        }
        builder.Append('"');
        return builder.ToString();
    }
}
