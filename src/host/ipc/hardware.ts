import { t } from '../../shared/i18n/index.js';
import { z } from 'zod';
import { unsupported } from '../../core/errors.js';
import type { HardwareSnapshot } from '../../shared/desktop.js';
import { cpuPercent, readCpuTicks, readMemory, WindowsHardwareGpuSampler, type CpuTicks } from '../hardware-monitor.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

const SAMPLE_INTERVAL_MS = 2_000;
const hardwareRequestInputSchema = z.undefined();

type SnapshotListener = (snapshot: HardwareSnapshot) => void;

interface GpuSampler {
  sample(): Promise<HardwareSnapshot['gpu']>;
  stop(): void;
}

interface HardwareMonitorOptions {
  enabled: boolean;
  isWindowVisible(webContentsId: number): boolean;
  gpuSampler?: GpuSampler;
}

interface SamplingRun {
  timer: NodeJS.Timeout;
  cpuBaseline: CpuTicks;
  gpu: HardwareSnapshot['gpu'];
  gpuPending: boolean;
}

/** 桌面宿主只持有一份采样循环，订阅和可见性按真实窗口身份判定。 */
export class HardwareMonitor {
  private readonly subscribers = new Map<number, SnapshotListener>();
  private readonly gpuSampler: GpuSampler | undefined;
  private enabled: boolean;
  private disposed = false;
  private run: SamplingRun | null = null;
  private snapshot: HardwareSnapshot = {
    cpuPercent: null,
    memoryUsedBytes: 0,
    memoryTotalBytes: 0,
    gpu: null,
    pollingActive: false,
    sampleSeq: 0,
    sampledAt: new Date(0).toISOString(),
  };

  constructor(private readonly options: HardwareMonitorOptions) {
    this.enabled = options.enabled;
    this.gpuSampler = options.gpuSampler ?? (process.platform === 'win32' ? new WindowsHardwareGpuSampler() : undefined);
  }

  getSnapshot(): HardwareSnapshot {
    return this.snapshot;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.refreshVisibility();
  }

  subscribe(webContentsId: number, listener: SnapshotListener): void {
    if (this.disposed) return;
    const wasActive = this.snapshot.pollingActive;
    this.subscribers.set(webContentsId, listener);
    this.refreshVisibility();
    if (wasActive === this.snapshot.pollingActive && this.options.isWindowVisible(webContentsId)) {
      this.notify(listener);
    }
  }

  unsubscribe(webContentsId: number): void {
    if (this.subscribers.delete(webContentsId)) this.refreshVisibility();
  }

  refreshVisibility(): void {
    if (this.disposed) return;
    const active = this.enabled && [...this.subscribers.keys()].some(this.options.isWindowVisible);
    if (active === this.snapshot.pollingActive) return;
    this.snapshot = { ...this.snapshot, pollingActive: active };
    if (active) {
      const run: SamplingRun = {
        timer: setInterval(() => this.sample(), SAMPLE_INTERVAL_MS).unref(),
        cpuBaseline: readCpuTicks(),
        gpu: null,
        gpuPending: false,
      };
      this.run = run;
      this.requestGpu(run);
    } else {
      this.stop();
    }
    // 恢复窗口时先发布状态，等完整采样间隔经过才推进序号。
    this.publish();
  }

  dispose(): void {
    this.disposed = true;
    this.subscribers.clear();
    this.stop();
    this.snapshot = { ...this.snapshot, pollingActive: false };
  }

  private stop(): void {
    if (!this.run) return;
    clearInterval(this.run.timer);
    this.run = null;
    this.gpuSampler?.stop();
  }

  private sample(): void {
    this.refreshVisibility();
    const run = this.run;
    if (!run) return;
    const ticks = readCpuTicks();
    this.snapshot = {
      cpuPercent: cpuPercent(run.cpuBaseline, ticks),
      ...readMemory(),
      gpu: run.gpu,
      pollingActive: true,
      sampleSeq: this.snapshot.sampleSeq + 1,
      sampledAt: new Date().toISOString(),
    };
    run.cpuBaseline = ticks;
    this.publish();
    if (this.run === run) this.requestGpu(run);
  }

  private requestGpu(run: SamplingRun): void {
    if (!this.gpuSampler || run.gpuPending) return;
    run.gpuPending = true;
    // 原生编译和计数器读取独立进行，CPU 与内存采样不会被 Windows 查询阻塞。
    const complete = (gpu: HardwareSnapshot['gpu']) => {
      if (this.run !== run) return;
      run.gpu = gpu;
      run.gpuPending = false;
    };
    void this.gpuSampler.sample().then(complete, () => complete(null));
  }

  private publish(): void {
    for (const [id, listener] of this.subscribers) {
      if (this.options.isWindowVisible(id)) this.notify(listener);
    }
  }

  private notify(listener: SnapshotListener): void {
    try {
      listener(this.snapshot);
    } catch {
      // 窗口可能在投递前销毁，其他窗口仍可接收。
    }
  }
}

export function registerHardwareHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  hardware?: HardwareMonitor,
): void {
  function requireHardware(raw: unknown): HardwareMonitor {
    parseWithSchema(hardwareRequestInputSchema, raw);
    if (!hardware) throw unsupported(t('errors.ipcHost.hardwareMonitor'));
    return hardware;
  }
  registerHandler(IPC_CHANNELS.HARDWARE_GET_SNAPSHOT, (_wc, raw) => requireHardware(raw).getSnapshot());
  registerHandler(IPC_CHANNELS.HARDWARE_SUBSCRIBE, (wc, raw) => {
    requireHardware(raw).subscribe(wc.id, (snapshot) => {
      if (!wc.isDestroyed?.()) wc.send(IPC_CHANNELS.HARDWARE_SNAPSHOT_EVENT, snapshot);
    });
  });
  registerHandler(IPC_CHANNELS.HARDWARE_UNSUBSCRIBE, (wc, raw) => requireHardware(raw).unsubscribe(wc.id));
}
