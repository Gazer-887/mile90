import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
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

function redactDiagnosticText(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, '<win-path>')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  if (!trimmed) return undefined;
  return trimmed.slice(-400);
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

export interface WorkerRawResponse {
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

export interface Win32WorkerSpawnSpec {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export interface Win32WorkerDiagnostics {
  spawnCount: number;
  readyCount: number;
  lastStartupMs: number | null;
  lastExitCode: number | null;
  lastExitSignal: NodeJS.Signals | null;
  lastStage: string;
  pipeErrorCount: number;
  lastPipeErrorCode: string | null;
  lastPipeErrorStream: string | null;
  startupTimeoutCount: number;
  requestTimeoutCount: number;
  runtimeRefCount: number;
  hasRunningChild: boolean;
  pendingCount: number;
}

export interface Win32WorkerClientOptions {
  spawnSpec?: () => Win32WorkerSpawnSpec;
  startupTimeoutMs?: number;
  idleTimeoutMs?: number;
  forceKillDelayMs?: number;
}

interface PendingRequest {
  resolve: (res: WorkerRawResponse) => void;
  reject: (err: Error) => void;
}

interface WorkerChildState {
  child: ChildProcessWithoutNullStreams;
  rl: readline.Interface;
  ready: boolean;
  disposing: boolean;
  terminated: boolean;
  stderrTail: string;
  startedAtMs: number;
  readyAtMs: number | null;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  forceKillTimer: NodeJS.Timeout | null;
  startupTimer: NodeJS.Timeout | null;
  readySettled: boolean;
  resolveReady: () => void;
  rejectReady: (err: Error) => void;
  pending: Map<string, PendingRequest>;
  abandonedHandlers: Map<
    string,
    { handle: (res: WorkerRawResponse) => Promise<void>; settle: () => void }
  >;
  earlyHandlers: Map<
    string,
    { handler: (ev: Win32EarlyStageIdentity) => void; requireAck: boolean }
  >;
  earlyAckId: string | null;
  earlyAckWaiters: Array<() => void>;
  pinnedStageIds: Set<string>;
}

const RESPONSE_PREFIX = '__JSLL_W32__';
const EARLY_EVENT_PREFIX = '__JSLL_W32_EARLY__';
const EARLY_ACK_PREFIX = '__JSLL_W32_EARLY_ACK__';

function buildMinimalWorkerEnv(): NodeJS.ProcessEnv {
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

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function isBuiltHandleGuardFresh(repoRoot: string): boolean {
  const sourcePath = path.join(repoRoot, 'resources', 'handle-guard', 'handle-guard.cs');
  const exePath = path.join(repoRoot, 'build', 'handle-guard', 'jsll-handle-guard.exe');
  const metaPath = path.join(repoRoot, 'build', 'handle-guard', 'jsll-handle-guard.meta.json');
  try {
    const exeStat = fs.statSync(exePath);
    if (!exeStat.isFile() || exeStat.size <= 0) return false;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
      sourceSha256?: unknown;
      exeSha256?: unknown;
    };
    const expectedSourceSha = sha256File(sourcePath);
    if (meta.sourceSha256 !== expectedSourceSha) return false;
    return sha256File(exePath) === meta.exeSha256;
  } catch {
    return false;
  }
}

function collectSearchSeeds(): string[] {
  const seeds: string[] = [];
  try {
    seeds.push(path.dirname(fileURLToPath(import.meta.url)));
  } catch {
    // 某些打包上下文没有可用的 import.meta.url
  }
  try {
    seeds.push(process.cwd());
  } catch {
    // cwd 不可读时忽略
  }
  return seeds;
}

/**
 * 解析受信任的 Windows 原生句柄守护程序（jsll-handle-guard.exe）。
 * 优先级：打包应用 resources/ -> 已安装 CLI 同级 resources/ -> app.asar 相邻 resources/
 * -> 仓库 build/handle-guard/（与 handle-guard.cs 源码哈希核对，过期则懒编译一次）-> 独立编译测试目录。
 * 不接受外部环境变量覆盖可执行文件路径，避免不可信重定向。
 */
export function resolveHandleGuardExecutable(): string {
  if (process.platform !== 'win32') {
    throw unsupported('Win32HandleGuard 仅适用于 Windows 平台');
  }

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    const packaged = path.join(resourcesPath, 'handle-guard', 'jsll-handle-guard.exe');
    if (isExistingFile(packaged)) {
      return packaged;
    }
  }

  if (process.execPath) {
    const execSibling = path.join(
      path.dirname(process.execPath),
      'resources',
      'handle-guard',
      'jsll-handle-guard.exe',
    );
    if (isExistingFile(execSibling)) {
      return execSibling;
    }
  }

  const seeds = collectSearchSeeds();
  for (const seed of seeds) {
    let dir = path.resolve(seed);
    for (let depth = 0; depth < 12; depth += 1) {
      if (path.basename(dir).toLowerCase() === 'app.asar') {
        const asarSibling = path.join(path.dirname(dir), 'handle-guard', 'jsll-handle-guard.exe');
        if (isExistingFile(asarSibling)) {
          return asarSibling;
        }
      }

      const sourcePath = path.join(dir, 'resources', 'handle-guard', 'handle-guard.cs');
      const buildScript = path.join(dir, 'scripts', 'build', 'build-handle-guard.mjs');
      const builtExe = path.join(dir, 'build', 'handle-guard', 'jsll-handle-guard.exe');
      if (isExistingFile(path.join(dir, 'package.json')) && isExistingFile(sourcePath) && isExistingFile(buildScript)) {
        if (isBuiltHandleGuardFresh(dir)) {
          return builtExe;
        }
        const buildRes = spawnSync(process.execPath, [buildScript, '--quiet'], {
          cwd: dir,
          stdio: 'pipe',
          windowsHide: true,
          timeout: 60_000,
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
          },
        });
        if (buildRes.status === 0 && isExistingFile(builtExe)) {
          return builtExe;
        }
        if (isBuiltHandleGuardFresh(dir)) {
          return builtExe;
        }
        const errTail = redactDiagnosticText(
          buildRes.error?.message ||
            (typeof buildRes.stderr === 'string'
              ? buildRes.stderr
              : Buffer.isBuffer(buildRes.stderr)
                ? buildRes.stderr.toString('utf8')
                : ''),
        );
        throw unsupported(
          'Windows 原生句柄守护程序编译失败（拒绝静默降级为无锁写入）',
          errTail,
        );
      }

      if (!isExistingFile(sourcePath) && isExistingFile(builtExe)) {
        return builtExe;
      }

      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  throw unsupported('未找到 Windows 原生文件句柄守护程序 jsll-handle-guard.exe（拒绝静默降级为无锁写入）');
}

export class Win32WorkerClient {
  private active: WorkerChildState | null = null;
  private startPromise: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private seq = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private runtimeRefCount = 0;
  private disposeWhenIdle = false;

  private readonly spawnSpecOverride?: () => Win32WorkerSpawnSpec;
  private readonly startupTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly forceKillDelayMs: number;

  private spawnCount = 0;
  private readyCount = 0;
  private lastStartupMs: number | null = null;
  private lastExitCode: number | null = null;
  private lastExitSignal: NodeJS.Signals | null = null;
  private lastStage = 'idle';
  private pipeErrorCount = 0;
  private lastPipeErrorCode: string | null = null;
  private lastPipeErrorStream: string | null = null;
  private startupTimeoutCount = 0;
  private requestTimeoutCount = 0;

  constructor(options?: Win32WorkerClientOptions) {
    this.spawnSpecOverride = options?.spawnSpec;
    this.startupTimeoutMs = options?.startupTimeoutMs ?? 20_000;
    this.idleTimeoutMs = options?.idleTimeoutMs ?? 5_000;
    this.forceKillDelayMs = options?.forceKillDelayMs ?? 250;
  }

  getDiagnostics(): Win32WorkerDiagnostics {
    return {
      spawnCount: this.spawnCount,
      readyCount: this.readyCount,
      lastStartupMs: this.lastStartupMs,
      lastExitCode: this.lastExitCode,
      lastExitSignal: this.lastExitSignal,
      lastStage: this.lastStage,
      pipeErrorCount: this.pipeErrorCount,
      lastPipeErrorCode: this.lastPipeErrorCode,
      lastPipeErrorStream: this.lastPipeErrorStream,
      startupTimeoutCount: this.startupTimeoutCount,
      requestTimeoutCount: this.requestTimeoutCount,
      runtimeRefCount: this.runtimeRefCount,
      hasRunningChild: this.hasRunningChild(),
      pendingCount: this.active?.pending.size ?? 0,
    };
  }

  hasRunningChild(): boolean {
    const state = this.active;
    return Boolean(
      state &&
        !state.disposing &&
        !state.terminated &&
        !state.child.killed &&
        state.child.exitCode === null,
    );
  }

  retainRuntime(): void {
    this.runtimeRefCount += 1;
    this.disposeWhenIdle = false;
  }

  releaseRuntime(): void {
    if (this.runtimeRefCount > 0) {
      this.runtimeRefCount -= 1;
    }
    if (this.runtimeRefCount > 0) {
      return;
    }
    if (this.isIdle()) {
      this.dispose();
    } else {
      this.disposeWhenIdle = true;
    }
  }

  private isIdle(): boolean {
    const state = this.active;
    if (!state) return !this.startPromise;
    return (
      !this.startPromise &&
      state.pending.size === 0 &&
      state.abandonedHandlers.size === 0 &&
      state.pinnedStageIds.size === 0
    );
  }

  private maybeFlushDeferredDispose(): void {
    if (this.disposeWhenIdle && this.runtimeRefCount === 0 && this.isIdle()) {
      this.disposeWhenIdle = false;
      this.dispose();
    }
  }

  trackStagePin(pinId: string): void {
    const state = this.active;
    if (pinId && state && !state.disposing && !state.terminated) {
      state.pinnedStageIds.add(pinId);
      this.clearIdleTimer();
    }
  }

  untrackStagePin(pinId: string): void {
    const state = this.active;
    if (pinId && state) {
      state.pinnedStageIds.delete(pinId);
      if (this.isIdle() && this.hasRunningChild()) {
        this.maybeFlushDeferredDispose();
        if (this.hasRunningChild()) {
          this.resetIdleTimer();
        }
      }
    }
  }

  private releaseEarlyAckGate(state: WorkerChildState, id?: string): void {
    if (id !== undefined && state.earlyAckId !== id) {
      return;
    }
    state.earlyAckId = null;
    const waiters = state.earlyAckWaiters;
    state.earlyAckWaiters = [];
    for (const wake of waiters) {
      wake();
    }
  }

  private async waitForEarlyAckGate(state: WorkerChildState | null): Promise<void> {
    if (!state) return;
    while (state.earlyAckId !== null && !state.disposing && !state.terminated) {
      await new Promise<void>((resolve) => {
        state.earlyAckWaiters.push(resolve);
      });
    }
  }

  private refChild(state: WorkerChildState | null): void {
    if (!state || state.disposing || state.terminated) {
      return;
    }
    const { child } = state;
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

  private unrefChild(state: WorkerChildState | null): void {
    if (!state) return;
    const { child } = state;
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

  private unrefIfIdle(): void {
    const state = this.active;
    if (!state) return;
    if (this.startPromise || state.pending.size > 0 || state.abandonedHandlers.size > 0) {
      return;
    }
    this.unrefChild(state);
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    if (!this.hasRunningChild()) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.isIdle()) {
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

  private closeStateResources(state: WorkerChildState): void {
    if (state.startupTimer) {
      clearTimeout(state.startupTimer);
      state.startupTimer = null;
    }
    try {
      state.rl.close();
    } catch {
      // ignore
    }
  }

  private rejectAllInState(state: WorkerChildState, error: Error): void {
    if (!state.readySettled) {
      state.readySettled = true;
      state.rejectReady(error);
    }
    const pendingEntries = Array.from(state.pending.values());
    state.pending.clear();
    for (const waiter of pendingEntries) {
      waiter.reject(error);
    }
    const abandonedEntries = Array.from(state.abandonedHandlers.values());
    state.abandonedHandlers.clear();
    for (const lateEntry of abandonedEntries) {
      lateEntry.settle();
    }
    state.earlyHandlers.clear();
    this.releaseEarlyAckGate(state);
    state.pinnedStageIds.clear();
  }

  private destroyStreamsAndKill(state: WorkerChildState): void {
    const { child } = state;
    try {
      if (!child.stdin.destroyed) {
        child.stdin.destroy();
      }
    } catch {
      // ignore
    }
    try {
      if (!state.terminated && child.exitCode === null && !child.killed) {
        child.kill();
      }
    } catch {
      // ignore
    }
    this.unrefChild(state);
  }

  private failChild(state: WorkerChildState, error: Error, killProcess: boolean): void {
    if (this.active === state) {
      this.clearIdleTimer();
      this.active = null;
    }
    state.disposing = true;
    this.closeStateResources(state);
    this.rejectAllInState(state, error);
    if (killProcess) {
      this.destroyStreamsAndKill(state);
    }
  }

  private handleStreamError(state: WorkerChildState, streamName: 'stdin' | 'stdout' | 'stderr', err: Error): void {
    const errno = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';

    if (state.disposing || state.terminated) {
      this.closeStateResources(state);
      return;
    }

    this.pipeErrorCount += 1;
    this.lastPipeErrorCode = errno;
    this.lastPipeErrorStream = streamName;
    this.lastStage = `pipe-error:${streamName}:${errno}`;
    const error = makeInternalError(
      `Windows 原生句柄守护进程通信管道中断（stream=${streamName}, code=${errno}）`,
      redactDiagnosticText(state.stderrTail || err.message),
    );
    this.failChild(state, error, true);
  }

  private handleChildError(state: WorkerChildState, err: Error): void {
    this.lastStage = 'spawn-error';
    if (state.disposing || state.terminated) {
      this.closeStateResources(state);
      return;
    }
    const error = unsupported(
      'Windows 原生句柄守护进程启动失败（拒绝静默降级为无锁写入）',
      redactDiagnosticText(err.message),
    );
    this.failChild(state, error, true);
  }

  private handleChildExit(
    state: WorkerChildState,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    state.terminated = true;
    state.exitCode = code;
    state.exitSignal = signal;
    if (state.forceKillTimer) {
      clearTimeout(state.forceKillTimer);
      state.forceKillTimer = null;
    }
    this.lastExitCode = code;
    this.lastExitSignal = signal;
    this.closeStateResources(state);

    if (state.disposing) {
      return;
    }

    this.lastStage = `unexpected-exit:${String(code ?? signal ?? 'unknown')}`;
    const elapsedMs = Date.now() - state.startedAtMs;
    const error = makeInternalError(
      `Windows 原生句柄守护进程意外退出（code=${String(code)}, signal=${String(signal)}, stage=${state.ready ? 'running' : 'startup'}, elapsedMs=${elapsedMs}）`,
      redactDiagnosticText(state.stderrTail),
    );
    this.failChild(state, error, false);
  }

  private writeLineToChild(
    state: WorkerChildState,
    line: string,
    options?: { allowDuringDispose?: boolean; endAfterWrite?: boolean },
  ): boolean {
    const allowDuringDispose = Boolean(options?.allowDuringDispose);
    if (!allowDuringDispose && (state.disposing || state.terminated)) {
      return false;
    }
    if (state.terminated || state.child.exitCode !== null || state.child.stdin.destroyed || !state.child.stdin.writable) {
      if (!allowDuringDispose) {
        this.handleStreamError(state, 'stdin', Object.assign(new Error('stdin not writable'), { code: 'EPIPE' }));
      }
      return false;
    }

    try {
      state.child.stdin.write(line, 'utf8', (err) => {
        if (err) {
          this.handleStreamError(state, 'stdin', err);
        }
      });
      if (options?.endAfterWrite) {
        state.child.stdin.end();
      }
      return true;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.handleStreamError(state, 'stdin', error);
      return false;
    }
  }

  private handleLine(state: WorkerChildState, line: string): void {
    if (this.active !== state || state.disposing || state.terminated) {
      return;
    }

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
        const earlyEntry = state.earlyHandlers.get(parsedEv.id);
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
              this.writeLineToChild(
                state,
                `${EARLY_ACK_PREFIX}:${parsedEv.id}:${ackOk ? 'OK' : 'FAIL'}\n`,
              );
              this.releaseEarlyAckGate(state, parsedEv.id);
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
      if (!state.readySettled) {
        state.readySettled = true;
        state.ready = true;
        state.readyAtMs = Date.now();
        if (state.startupTimer) {
          clearTimeout(state.startupTimer);
          state.startupTimer = null;
        }
        this.readyCount += 1;
        this.lastStartupMs = state.readyAtMs - state.startedAtMs;
        this.lastStage = 'ready';
        state.resolveReady();
      }
      return;
    }

    const waiter = state.pending.get(parsed.id);
    if (waiter) {
      state.pending.delete(parsed.id);
      state.earlyHandlers.delete(parsed.id);
      this.releaseEarlyAckGate(state, parsed.id);
      waiter.resolve(parsed);
      return;
    }

    const lateEntry = state.abandonedHandlers.get(parsed.id);
    if (lateEntry) {
      state.abandonedHandlers.delete(parsed.id);
      state.earlyHandlers.delete(parsed.id);
      this.releaseEarlyAckGate(state, parsed.id);
      void lateEntry.handle(parsed).finally(() => {
        if (this.active === state && this.isIdle() && this.hasRunningChild()) {
          this.maybeFlushDeferredDispose();
          if (this.active === state && this.hasRunningChild()) {
            this.resetIdleTimer();
          }
        }
        this.unrefIfIdle();
      });
    }
  }

  private resolveSpawnSpec(): Win32WorkerSpawnSpec {
    if (this.spawnSpecOverride) {
      return this.spawnSpecOverride();
    }
    const exePath = resolveHandleGuardExecutable();
    return {
      command: exePath,
      args: [],
      env: buildMinimalWorkerEnv(),
    };
  }

  private async ensureStarted(): Promise<WorkerChildState> {
    if (process.platform !== 'win32' && !this.spawnSpecOverride) {
      throw unsupported('Win32HandleGuard 仅适用于 Windows 平台');
    }

    const existing = this.active;
    if (existing && !existing.disposing && !existing.terminated && existing.child.exitCode === null) {
      if (this.startPromise) {
        await this.startPromise;
      }
      if (this.active === existing && existing.ready && !existing.disposing && !existing.terminated) {
        return existing;
      }
    }

    this.clearIdleTimer();
    const spec = this.resolveSpawnSpec();
    this.spawnCount += 1;
    this.lastStage = 'spawning';
    const startedAtMs = Date.now();

    const child = spawn(spec.command, spec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      env: spec.env ?? buildMinimalWorkerEnv(),
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const currentStartPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const state: WorkerChildState = {
      child,
      rl,
      ready: false,
      disposing: false,
      terminated: false,
      stderrTail: '',
      startedAtMs,
      readyAtMs: null,
      exitCode: null,
      exitSignal: null,
      forceKillTimer: null,
      startupTimer: null,
      readySettled: false,
      resolveReady,
      rejectReady,
      pending: new Map(),
      abandonedHandlers: new Map(),
      earlyHandlers: new Map(),
      earlyAckId: null,
      earlyAckWaiters: [],
      pinnedStageIds: new Set(),
    };

    this.active = state;
    this.startPromise = currentStartPromise;
    this.refChild(state);

    // 启动后立即挂齐三条流与子进程错误监听，杜绝未捕获 EPIPE/EOF 异常。
    child.stdin.on('error', (err) => this.handleStreamError(state, 'stdin', err));
    child.stdout.on('error', (err) => this.handleStreamError(state, 'stdout', err));
    child.stderr.on('error', (err) => this.handleStreamError(state, 'stderr', err));
    child.stderr.on('data', (chunk: Buffer) => {
      state.stderrTail = (state.stderrTail + chunk.toString('utf8')).slice(-2000);
    });
    rl.on('error', () => {
      // 由 stdout error 事件统一处理并传播给在途请求
    });
    rl.on('line', (line: string) => this.handleLine(state, line));
    child.once('error', (err) => this.handleChildError(state, err));
    child.once('exit', (code, sig) => this.handleChildExit(state, code, sig));

    state.startupTimer = setTimeout(() => {
      state.startupTimer = null;
      if (state.ready || state.disposing || state.terminated) return;
      this.startupTimeoutCount += 1;
      this.lastStage = 'startup-timeout';
      const elapsedMs = Date.now() - state.startedAtMs;
      const error = makeInternalError(
        `Windows 原生句柄守护进程启动超时（>${this.startupTimeoutMs}ms，stage=startup, elapsedMs=${elapsedMs}）`,
        redactDiagnosticText(state.stderrTail),
      );
      this.failChild(state, error, true);
    }, this.startupTimeoutMs);
    state.startupTimer.unref?.();

    try {
      await currentStartPromise;
      return state;
    } finally {
      if (this.startPromise === currentStartPromise) {
        this.startPromise = null;
      }
      this.unrefIfIdle();
      this.maybeFlushDeferredDispose();
    }
  }

  async send(
    payload: Record<string, unknown>,
    options?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      preSendSignal?: AbortSignal;
      onEarlyEvent?: (ev: Win32EarlyStageIdentity) => void;
      requireEarlyAck?: boolean;
      onLateResponse?: (res: WorkerRawResponse) => void | Promise<void>;
      onLatePending?: (lateDone: Promise<void>) => void;
    },
  ): Promise<WorkerRawResponse> {
    const timeoutMs = options?.timeoutMs ?? 20_000;
    const signal = options?.signal;
    const preSendSignal = options?.preSendSignal;
    if (signal?.aborted) {
      throw makeAbortedError('Win32 句柄读取已被取消（放弃等待结果）');
    }
    if (preSendSignal?.aborted) {
      throw makeAbortedError('写操作在发送前已被取消：磁盘未做任何改动');
    }
    const onEarlyEvent = options?.onEarlyEvent;
    const requireEarlyAck = Boolean(onEarlyEvent && options?.requireEarlyAck);
    const onLateResponse = options?.onLateResponse;
    const onLatePending = options?.onLatePending;
    let timeoutLateDone: Promise<void> | null = null;
    this.refChild(this.active);

    const run = async (): Promise<WorkerRawResponse> => {
      if (signal?.aborted) {
        throw makeAbortedError('Win32 句柄读取已被取消（放弃等待结果）');
      }
      if (preSendSignal?.aborted) {
        throw makeAbortedError('写操作在发送前已被取消：磁盘未做任何改动');
      }
      await this.waitForEarlyAckGate(this.active);
      if (signal?.aborted) {
        throw makeAbortedError('Win32 句柄读取已被取消（放弃等待结果）');
      }
      if (preSendSignal?.aborted) {
        throw makeAbortedError('写操作在发送前已被取消：磁盘未做任何改动');
      }

      const state = await this.ensureStarted();
      if (signal?.aborted) {
        throw makeAbortedError('Win32 句柄读取已被取消（放弃等待结果）');
      }
      if (preSendSignal?.aborted) {
        throw makeAbortedError('写操作在发送前已被取消：磁盘未做任何改动');
      }
      if (this.active !== state || state.disposing || state.terminated || state.child.exitCode !== null) {
        throw makeInternalError('Win32 句柄守护进程不可用');
      }

      this.refChild(state);
      const id = `w32_${++this.seq}`;
      const line = `${JSON.stringify({ id, ...payload })}\n`;
      const opName = typeof payload.op === 'string' ? payload.op : 'unknown';
      const sentAtMs = Date.now();
      this.lastStage = `request:${opName}`;

      return await new Promise<WorkerRawResponse>((resolve, reject) => {
        if (onEarlyEvent) {
          state.earlyHandlers.set(id, { handler: onEarlyEvent, requireAck: requireEarlyAck });
          if (requireEarlyAck) {
            state.earlyAckId = id;
          }
        }
        const timer = setTimeout(() => {
          this.requestTimeoutCount += 1;
          this.lastStage = `request-timeout:${opName}`;
          state.pending.delete(id);
          if (onLateResponse) {
            let finishLate!: () => void;
            const lateDone = new Promise<void>((r) => {
              finishLate = r;
            });
            timeoutLateDone = lateDone;
            state.abandonedHandlers.set(id, {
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
            state.earlyHandlers.delete(id);
            this.releaseEarlyAckGate(state, id);
          }
          this.unrefIfIdle();
          this.maybeFlushDeferredDispose();
          const elapsedMs = Date.now() - sentAtMs;
          reject(
            makeInternalError(
              `Win32 句柄操作超时（>${timeoutMs}ms，op=${opName}, elapsedMs=${elapsedMs}）`,
            ),
          );
        }, timeoutMs);
        timer.unref?.();

        state.pending.set(id, {
          resolve: (res) => {
            clearTimeout(timer);
            state.pending.delete(id);
            state.earlyHandlers.delete(id);
            this.releaseEarlyAckGate(state, id);
            this.lastStage = `done:${opName}`;
            this.unrefIfIdle();
            this.maybeFlushDeferredDispose();
            if (this.active === state && this.isIdle() && this.hasRunningChild()) {
              this.resetIdleTimer();
            }
            resolve(res);
          },
          reject: (err) => {
            clearTimeout(timer);
            state.pending.delete(id);
            state.earlyHandlers.delete(id);
            this.releaseEarlyAckGate(state, id);
            this.unrefIfIdle();
            this.maybeFlushDeferredDispose();
            if (this.active === state && this.isIdle() && this.hasRunningChild()) {
              this.resetIdleTimer();
            }
            reject(err);
          },
        });

        this.clearIdleTimer();
        this.writeLineToChild(state, line);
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
      this.unrefIfIdle();
      this.maybeFlushDeferredDispose();
    }
  }

  dispose(options?: { forceImmediate?: boolean }): void {
    this.clearIdleTimer();
    this.disposeWhenIdle = false;
    const state = this.active;
    this.active = null;
    this.startPromise = null;
    if (!state) {
      return;
    }

    state.disposing = true;
    this.closeStateResources(state);
    this.rejectAllInState(state, makeInternalError('Win32 句柄守护进程已关闭'));

    if (state.terminated || state.child.exitCode !== null) {
      this.unrefChild(state);
      return;
    }

    const forceImmediate = Boolean(options?.forceImmediate);
    if (!forceImmediate && state.ready && !state.child.stdin.destroyed && state.child.stdin.writable) {
      // 优雅退出：发送 quit 并关闭 stdin，等待守护进程自行释放内核句柄并正常退出；
      // 禁止同 tick 紧跟 kill() 抢断刚入队的 stdin 写入（直接触发 write EPIPE）。
      this.writeLineToChild(state, `${JSON.stringify({ id: 'quit', op: 'quit' })}\n`, {
        allowDuringDispose: true,
        endAfterWrite: true,
      });
      this.unrefChild(state);
      state.forceKillTimer = setTimeout(() => {
        state.forceKillTimer = null;
        if (!state.terminated && state.child.exitCode === null) {
          this.destroyStreamsAndKill(state);
        }
      }, this.forceKillDelayMs);
      state.forceKillTimer.unref?.();
      return;
    }

    // 未完成握手或进程退出钩子（exit）：不向可能已关闭或阻塞的管道写 quit，直接销毁流并终止子进程。
    this.destroyStreamsAndKill(state);
  }
}

export function createWin32WorkerClientForTest(options?: Win32WorkerClientOptions): Win32WorkerClient {
  return new Win32WorkerClient(options);
}

const defaultWorker = new Win32WorkerClient();
process.once('beforeExit', () => {
  defaultWorker.dispose();
});
process.once('exit', () => {
  defaultWorker.dispose({ forceImmediate: true });
});

export function retainWin32HandleWorker(): void {
  defaultWorker.retainRuntime();
}

export function releaseWin32HandleWorker(): void {
  defaultWorker.releaseRuntime();
}

export function disposeWin32HandleWorker(): void {
  defaultWorker.dispose();
}

export function getWin32HandleWorkerDiagnostics(): Win32WorkerDiagnostics {
  return defaultWorker.getDiagnostics();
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
  const res = await defaultWorker.send(
    {
      op: 'writeExisting',
      rootCanonical,
      relSegments,
      expectedBeforeHash: options.expectedBeforeHash,
      contentBase64: options.content.toString('base64'),
      holdLockMs: options.holdLockMs ?? 0,
      maxHashBytes: options.maxHashBytes ?? -1,
    },
    { preSendSignal: options.signal },
  );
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
  const res = await defaultWorker.send(
    {
      op: 'createNew',
      rootCanonical,
      relSegments,
      allowCreateDirs: options.allowCreateDirs,
      contentBase64: options.content.toString('base64'),
    },
    { preSendSignal: options.signal },
  );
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
