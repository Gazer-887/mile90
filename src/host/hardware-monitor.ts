import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process';
import { cpus, freemem, totalmem } from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import type { HardwareSnapshot } from '../shared/desktop.js';
import { sanitizeChildEnv } from './env-sanitizer.js';

function windowsSystemDirectory(env: NodeJS.ProcessEnv): string | undefined {
  const root = Object.entries(env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1];
  return root && /^[a-z]:[\\/]/i.test(root) ? path.join(root, 'System32') : undefined;
}

export interface CpuTicks {
  coreCount: number;
  idle: number;
  total: number;
}

export function readCpuTicks(): CpuTicks {
  const cores = cpus();
  let idle = 0;
  let total = 0;
  for (const { times } of cores) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { coreCount: cores.length, idle, total };
}

export function cpuPercent(previous: CpuTicks, current: CpuTicks): number | null {
  const total = current.total - previous.total;
  const idle = current.idle - previous.idle;
  if (current.coreCount !== previous.coreCount || total <= 0 || idle < 0 || idle > total) return null;
  return (1 - idle / total) * 100;
}

export function readMemory(): Pick<HardwareSnapshot, 'memoryUsedBytes' | 'memoryTotalBytes'> {
  const memoryTotalBytes = totalmem();
  return { memoryUsedBytes: Math.max(0, memoryTotalBytes - freemem()), memoryTotalBytes };
}

// 编译输入来自打包时内嵌源码。经 stdin 发送源码以避开 Win32 命令行长度上限。
const PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
$compiler = New-Object System.CodeDom.Compiler.CompilerParameters
$compiler.CompilerOptions = '/langversion:5'
[void]$compiler.ReferencedAssemblies.Add('System.Web.Extensions.dll')
Add-Type -TypeDefinition $source -CompilerParameters $compiler
[JsllGpuWorker]::Run()
`;

const WORKER_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;

public static class JsllGpuWorker
{
    private const int DxgiNotFound = unchecked((int)0x887A0002);
    private const uint PdhMoreData = 0x800007D2;
    private const uint PdhFmtDouble = 0x200;
    private const int MaxPdhBufferBytes = 4 * 1024 * 1024;
    private const int RefreshEvery = 30;

    [StructLayout(LayoutKind.Sequential)]
    private struct Luid
    {
        public uint LowPart;
        public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct AdapterDescription
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string Description;
        public uint VendorId;
        public uint DeviceId;
        public uint SubSysId;
        public uint Revision;
        public UIntPtr DedicatedVideoMemory;
        public UIntPtr DedicatedSystemMemory;
        public UIntPtr SharedSystemMemory;
        public Luid AdapterLuid;
        public uint Flags;
    }

    [DllImport("dxgi.dll", ExactSpelling = true)]
    private static extern int CreateDXGIFactory1(ref Guid iid, out IntPtr factory);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int EnumAdapters1(IntPtr factory, uint index, out IntPtr adapter);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetDesc1(IntPtr adapter, out AdapterDescription description);

    private static IntPtr ReadVtableSlot(IntPtr instance, int index)
    {
        return Marshal.ReadIntPtr(Marshal.ReadIntPtr(instance), index * IntPtr.Size);
    }

    private static AdapterDescription? FindAdapter()
    {
        Guid iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
        IntPtr factory;
        if (CreateDXGIFactory1(ref iid, out factory) < 0) return null;
        try
        {
            EnumAdapters1 enumerate = (EnumAdapters1)Marshal.GetDelegateForFunctionPointer(
                ReadVtableSlot(factory, 12), typeof(EnumAdapters1));
            AdapterDescription? best = null;
            for (uint i = 0; ; i++)
            {
                IntPtr adapter;
                int hr = enumerate(factory, i, out adapter);
                if (hr == DxgiNotFound) break;
                if (hr < 0) return null;
                try
                {
                    GetDesc1 getDescription = (GetDesc1)Marshal.GetDelegateForFunctionPointer(
                        ReadVtableSlot(adapter, 10), typeof(GetDesc1));
                    AdapterDescription description;
                    if (getDescription(adapter, out description) < 0) continue;
                    if ((description.Flags & 2) != 0 || description.VendorId == 0x1414) continue;
                    if (!best.HasValue || description.DedicatedVideoMemory.ToUInt64() > best.Value.DedicatedVideoMemory.ToUInt64())
                        best = description;
                }
                finally { Marshal.Release(adapter); }
            }
            return best;
        }
        finally { Marshal.Release(factory); }
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct CounterValue
    {
        [FieldOffset(0)] public uint CStatus;
        [FieldOffset(8)] public double DoubleValue;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CounterItem
    {
        public IntPtr Name;
        public CounterValue Value;
    }

    [DllImport("pdh.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint PdhOpenQueryW(string source, UIntPtr userData, out IntPtr query);
    [DllImport("pdh.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint PdhAddEnglishCounterW(IntPtr query, string path, UIntPtr userData, out IntPtr counter);
    [DllImport("pdh.dll", ExactSpelling = true)]
    private static extern uint PdhCollectQueryData(IntPtr query);
    [DllImport("pdh.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint PdhGetFormattedCounterArrayW(
        IntPtr counter, uint format, ref uint bufferSize, out uint itemCount, IntPtr items);
    [DllImport("pdh.dll", ExactSpelling = true)]
    private static extern uint PdhCloseQuery(IntPtr query);

    private static void ReadCounters(IntPtr counter, Action<string, double> accept)
    {
        if (counter == IntPtr.Zero) return;
        uint bytes = 0;
        uint count;
        if (PdhGetFormattedCounterArrayW(counter, PdhFmtDouble, ref bytes, out count, IntPtr.Zero) != PdhMoreData)
            return;
        if (bytes == 0 || bytes > MaxPdhBufferBytes) return;
        uint capacity = bytes;
        IntPtr buffer = Marshal.AllocHGlobal((int)capacity);
        try
        {
            if (PdhGetFormattedCounterArrayW(counter, PdhFmtDouble, ref bytes, out count, buffer) != 0) return;
            int stride = Marshal.SizeOf(typeof(CounterItem));
            if (count > capacity / stride) return;
            for (int i = 0; i < count; i++)
            {
                CounterItem item = (CounterItem)Marshal.PtrToStructure(IntPtr.Add(buffer, i * stride), typeof(CounterItem));
                if (item.Value.CStatus != 0 && item.Value.CStatus != 1) continue;
                double value = item.Value.DoubleValue;
                if (value < 0 || Double.IsNaN(value) || Double.IsInfinity(value)) continue;
                string name = Marshal.PtrToStringUni(item.Name);
                if (name != null) accept(name, value);
            }
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private sealed class GpuCounters : IDisposable
    {
        private IntPtr query;
        private IntPtr engines;
        private IntPtr memory;
        private bool hasBaseline;

        public GpuCounters()
        {
            if (PdhOpenQueryW(null, UIntPtr.Zero, out query) != 0) query = IntPtr.Zero;
            if (query == IntPtr.Zero) return;
            // GPU Engine 对象缺失（PDH_CSTATUS_NO_OBJECT）和其他初始化失败均保留 CPU/RAM。
            if (PdhAddEnglishCounterW(query, @"\GPU Engine(*)\Utilization Percentage", UIntPtr.Zero, out engines) != 0)
                engines = IntPtr.Zero;
            if (PdhAddEnglishCounterW(query, @"\GPU Adapter Memory(*)\Dedicated Usage", UIntPtr.Zero, out memory) != 0)
                memory = IntPtr.Zero;
        }

        public object Sample(AdapterDescription adapter, string luid)
        {
            if (engines == IntPtr.Zero) return null;
            bool collected = PdhCollectQueryData(query) == 0;
            double? utilization = null;
            double? usedMemory = null;
            if (collected)
            {
                if (hasBaseline)
                {
                    Dictionary<string, double> usageByEngine = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
                    ReadCounters(engines, delegate(string name, double value)
                    {
                        int match = FindLuid(name, luid);
                        if (match < 0) return;
                        int engineStart = match + luid.Length;
                        if (!name.Substring(engineStart).StartsWith("_phys_", StringComparison.OrdinalIgnoreCase)) return;
                        int engineIndex = name.IndexOf("_eng_", engineStart + 6, StringComparison.OrdinalIgnoreCase);
                        if (engineIndex < 0) return;
                        int engineType = name.IndexOf("_engtype_", engineIndex + 5, StringComparison.OrdinalIgnoreCase);
                        if (engineType < 0) return;
                        // 同一物理引擎的各进程占用先相加，再取最忙引擎。
                        string engine = name.Substring(engineStart, engineType - engineStart);
                        double prior;
                        usageByEngine.TryGetValue(engine, out prior);
                        usageByEngine[engine] = prior + value;
                    });
                    if (usageByEngine.Count > 0)
                    {
                        double busiest = 0;
                        foreach (double value in usageByEngine.Values) busiest = Math.Max(busiest, value);
                        utilization = Math.Min(100, busiest);
                    }
                }
                ReadCounters(memory, delegate(string name, double value)
                {
                    if (FindLuid(name, luid) >= 0) usedMemory = usedMemory.GetValueOrDefault() + value;
                });
            }
            hasBaseline = collected;
            ulong capacity = adapter.DedicatedVideoMemory.ToUInt64();
            return new {
                name = adapter.Description,
                utilizationPercent = utilization,
                vramUsedBytes = usedMemory,
                vramTotalBytes = capacity == 0 ? (ulong?)null : capacity,
                source = "dxgi-pdh"
            };
        }

        public void Dispose()
        {
            if (query != IntPtr.Zero) PdhCloseQuery(query);
            query = IntPtr.Zero;
        }
    }

    private static int FindLuid(string name, string luid)
    {
        int match = name.IndexOf(luid, StringComparison.OrdinalIgnoreCase);
        if (match < 0 || (match > 0 && name[match - 1] != '_')) return -1;
        int end = match + luid.Length;
        return end == name.Length || name[end] == '_' ? match : -1;
    }

    public static void Run()
    {
        JavaScriptSerializer json = new JavaScriptSerializer();
        AdapterDescription? adapter = FindAdapter();
        if (!adapter.HasValue)
        {
            while (Console.ReadLine() != null) Console.WriteLine("null");
            return;
        }
        AdapterDescription device = adapter.Value;
        string luid = String.Format("luid_0x{0:X8}_0x{1:X8}", device.AdapterLuid.HighPart, device.AdapterLuid.LowPart);
        GpuCounters counters = new GpuCounters();
        int sampleCount = 0;
        try
        {
            while (Console.ReadLine() == "{\"op\":\"sample\"}")
            {
                object result = counters.Sample(device, luid);
                Console.WriteLine(json.Serialize(result));
                if (++sampleCount % RefreshEvery == 0)
                {
                    // 重建通配符查询以收纳新实例，此刻采基线，下轮可直接读速率。
                    counters.Dispose();
                    counters = new GpuCounters();
                    counters.Sample(device, luid);
                }
            }
        }
        finally { counters.Dispose(); }
    }
}
`;

const gpuResultSchema = z.object({
  name: z.string().max(128).nullable(),
  utilizationPercent: z.number().finite().min(0).max(100).nullable(),
  vramUsedBytes: z.number().finite().nonnegative().nullable(),
  vramTotalBytes: z.number().finite().nonnegative().nullable(),
  source: z.literal('dxgi-pdh'),
}).strict().nullable();

const MAX_WORKER_LINE_CHARS = 16_384;
const WORKER_START_TIMEOUT_MS = 10_000;
const WORKER_SAMPLE_TIMEOUT_MS = 4_000;
const WORKER_RETRY_DELAY_MS = 30_000;

type GpuSnapshot = HardwareSnapshot['gpu'];
type WorkerProcess = ChildProcessByStdio<Writable, Readable, null>;

interface PendingSample {
  promise: Promise<GpuSnapshot>;
  resolve: (sample: GpuSnapshot) => void;
  timeout: NodeJS.Timeout;
}

/** 由宿主采样循环持有，首次请求才编译和启动，停采同步回收进程树。 */
export class WindowsHardwareGpuSampler {
  private child: WorkerProcess | undefined;
  private pending: PendingSample | undefined;
  private retryAfter = 0;
  private output = '';

  sample(): Promise<GpuSnapshot> {
    if (this.pending) return this.pending.promise;
    if (Date.now() < this.retryAfter) return Promise.resolve(null);
    const starting = !this.child;
    const child = this.child ?? this.start();
    if (!child) return Promise.resolve(null);
    let resolve!: PendingSample['resolve'];
    const promise = new Promise<GpuSnapshot>((complete) => { resolve = complete; });
    const timeout = setTimeout(() => this.fail(child), starting ? WORKER_START_TIMEOUT_MS : WORKER_SAMPLE_TIMEOUT_MS).unref();
    this.pending = { promise, resolve, timeout };
    const request = '{"op":"sample"}\n';
    const input = starting ? `${Buffer.from(WORKER_SOURCE).toString('base64')}\n${request}` : request;
    child.stdin.write(input, (error) => { if (error) this.fail(child); });
    return promise;
  }

  stop(): void {
    const child = this.child;
    this.child = undefined;
    this.output = '';
    this.complete(null);
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const env = sanitizeChildEnv();
    const system = windowsSystemDirectory(env);
    if (system) {
      try {
        // 编译尚未结束时，PowerShell 持有 csc 子进程，必须同步关闭整棵树。
        execFileSync(path.join(system, 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
          cwd: system, env, windowsHide: true, timeout: 1500, stdio: 'ignore',
        });
        return;
      } catch {
        // 系统回收失败时仍尝试关闭直接子进程。
      }
    }
    child.kill();
  }

  private start(): WorkerProcess | undefined {
    const env = sanitizeChildEnv();
    const system = windowsSystemDirectory(env);
    if (!system) return undefined;
    const exe = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(exe, [
      '-NoProfile', '-NoLogo', '-NonInteractive', '-EncodedCommand', Buffer.from(PS_SCRIPT, 'utf16le').toString('base64'),
    ], { cwd: path.dirname(exe), env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    this.child = child;
    child.on('error', () => this.fail(child));
    child.on('exit', () => this.fail(child));
    child.stdin.on('error', () => this.fail(child));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.read(child, chunk));
    return child;
  }

  private read(child: WorkerProcess, chunk: string): void {
    if (this.child !== child) return;
    if (!this.pending || this.output.length + chunk.length > MAX_WORKER_LINE_CHARS) {
      this.fail(child);
      return;
    }
    this.output += chunk;
    const end = this.output.indexOf('\n');
    if (end < 0) return;
    try {
      if (end !== this.output.length - 1) throw new Error('GPU worker output frame');
      const result = gpuResultSchema.parse(JSON.parse(this.output.slice(0, end)));
      this.output = '';
      this.complete(result);
    } catch {
      this.fail(child);
    }
  }

  private fail(child: WorkerProcess): void {
    if (this.child !== child) return;
    this.retryAfter = Date.now() + WORKER_RETRY_DELAY_MS;
    this.stop();
  }

  private complete(result: GpuSnapshot): void {
    if (!this.pending) return;
    const { resolve, timeout } = this.pending;
    this.pending = undefined;
    clearTimeout(timeout);
    resolve(result);
  }
}
