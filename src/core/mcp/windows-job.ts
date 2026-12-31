import { translate } from '../../shared/i18n/index.js';
import { isAbsolute, join, win32 } from 'node:path';
import { existsSync } from 'node:fs';
import { localizedValidationError } from '../errors.js';

const LAUNCH_DATA = 'JIUSHILILU_MCP_LAUNCH';
const JOB_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$launch = ConvertFrom-Json ([Environment]::GetEnvironmentVariable('${LAUNCH_DATA}'))
[Environment]::SetEnvironmentVariable('${LAUNCH_DATA}', $null)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Tasks;

public static class McpProcessJob {
  [StructLayout(LayoutKind.Sequential)]
  private struct BasicLimits {
    public long PerProcessTime, PerJobTime;
    public uint Flags;
    public UIntPtr MinWorkingSet, MaxWorkingSet;
    public uint ActiveProcesses;
    public UIntPtr Affinity;
    public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct ExtendedLimits {
    public BasicLimits Basic;
    public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool SetInformationJobObject(IntPtr job, int type, ref ExtendedLimits limits, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  private static IntPtr job;

  public static void BindCurrentProcess() {
    job = CreateJobObject(IntPtr.Zero, null);
    var limits = new ExtendedLimits();
    limits.Basic.Flags = 0x2000;
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits)) ||
        !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle)) {
      throw new Win32Exception();
    }
  }

  private static async Task Pump(Stream source, Stream destination) {
    var buffer = new byte[8192];
    int count;
    while ((count = await source.ReadAsync(buffer, 0, buffer.Length)) > 0) {
      await destination.WriteAsync(buffer, 0, count);
      await destination.FlushAsync();
    }
  }

  public static int Run(string command, string args, string cwd) {
    BindCurrentProcess();
    var info = new ProcessStartInfo(command, args) {
      WorkingDirectory = cwd,
      UseShellExecute = false,
      CreateNoWindow = true,
      RedirectStandardInput = true,
      RedirectStandardOutput = true,
      RedirectStandardError = true
    };
    using (var child = Process.Start(info)) {
      var output = Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput());
      var input = Pump(Console.OpenStandardInput(), child.StandardInput.BaseStream);
      child.StandardError.BaseStream.CopyToAsync(Stream.Null);
      var exited = Task.Run(() => child.WaitForExit());
      Task.WhenAny(input, exited).GetAwaiter().GetResult();
      // 宿主异常退出时输入管道关闭，包装进程退出并由作业对象回收服务树。
      if (!child.HasExited) return 0;
      output.Wait(150);
      return child.ExitCode;
    }
  }
}
'@
exit [McpProcessJob]::Run($launch.command, $launch.args, $launch.cwd)
`;
const ENCODED_JOB_SCRIPT = Buffer.from(JOB_SCRIPT, 'utf16le').toString('base64');

function quoteWindowsArg(arg: string): string {
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export function wrapWindowsMcpLaunch(input: {
  command: string; args: string[]; cwd: string; env: Record<string, string>;
}) {
  const systemRoot = input.env.SYSTEMROOT ?? input.env.WINDIR;
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('无法定位本机系统目录');
  let { command, args } = input;
  // npm 和 npx 在 Windows 上通常由批处理转发，而批处理不能脱离外壳直接启动，
  // 这里改为用同目录的 node 直接运行对应的脚本入口。
  const npm = /^(npm|npx)(?:\.cmd)?$/i.exec(win32.basename(command));
  if (npm) {
    // 裸命令名沿 PATH 搜索；写了目录的只在它所在的目录里找。
    const dirs = win32.dirname(command) === '.' ? (input.env.PATH ?? '').split(';') : [win32.dirname(command)];
    let found = false;
    for (const dir of dirs) {
      const root = dir.replace(/^"|"$/g, '');
      if (!isAbsolute(root)) continue;
      const cli = join(root, 'node_modules', 'npm', 'bin', `${npm[1].toLowerCase()}-cli.js`);
      const executable = join(root, 'node.exe');
      if (existsSync(cli) && existsSync(executable)) {
        command = executable;
        args = [cli, ...args];
        found = true;
        break;
      }
    }
    if (!found) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreEcosystem.mcpNpmScriptMissing'));
    }
  }
  return {
    command: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', ENCODED_JOB_SCRIPT],
    env: {
      ...input.env,
      [LAUNCH_DATA]: JSON.stringify({ command, args: args.map(quoteWindowsArg).join(' '), cwd: input.cwd }),
    },
  };
}
