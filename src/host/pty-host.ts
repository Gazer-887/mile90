import { MAX_PTY_WRITE_BYTES } from '../shared/contracts/workbench.js';
import { t } from '../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { notFound, unsupported, validationError } from '../core/errors.js';
import type {
  WorkbenchPtyCreateInput,
  WorkbenchPtyEvent,
  WorkbenchPtySessionInfo,
} from '../shared/contracts.js';
import type { DesktopShellId } from '../shared/desktop.js';
import { sanitizeChildEnv } from './env-sanitizer.js';
import { killProcessTree } from './process-tree.js';
import { detectAvailableShells, type DetectedShell } from './shells.js';

/** 去掉 ANSI 转义与控制字符：终端输出尾部要作为摘要交给模型，不能带颜色码与光标指令。 */
function stripAnsi(text: string): string {
  // 控制字符是本函数的处理对象（不是误写），逐字符过滤比正则更清楚也不会踩 lint。
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    // ESC 序列：CSI（ESC [ ... 终止字节）与 OSC（ESC ] ... BEL）
    if (code === 0x1b) {
      const next = text.charCodeAt(i + 1);
      if (next === 0x5b) {
        // CSI：跳到终止字节（@ 到 ~）
        let j = i + 2;
        while (j < text.length) {
          const c = text.charCodeAt(j);
          if (c >= 0x40 && c <= 0x7e) break;
          j += 1;
        }
        i = j;
        continue;
      }
      if (next === 0x5d) {
        // OSC：跳到 BEL 或 ST
        let j = i + 2;
        while (j < text.length) {
          const c = text.charCodeAt(j);
          if (c === 0x07) break;
          if (c === 0x1b && text.charCodeAt(j + 1) === 0x5c) {
            j += 1;
            break;
          }
          j += 1;
        }
        i = j;
        continue;
      }
      // 其他两字符转义：ESC + 单字节
      i += 1;
      continue;
    }
    // 丢弃其余 C0 控制字符，保留 \n(0x0a) 与 \t(0x09)
    if ((code < 0x20 && code !== 0x0a && code !== 0x09) || code === 0x7f) {
      continue;
    }
    out += text[i];
  }
  return out;
}

interface NodePtyDisposable {
  dispose(): void;
}

interface NodePtyProcess {
  readonly pid: number;
  write(data: string): void;
  resize(columns: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): NodePtyDisposable;
  onExit(listener: (ev: { exitCode: number; signal?: number }) => void): NodePtyDisposable;
}

export interface NodePtyModule {
  spawn(
    file: string,
    args: string[] | string,
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string | undefined>;
      /** Windows：false 走兼容后端（winpty）。ConPTY 不可用时用于回退。 */
      useConpty?: boolean;
      useConptyDll?: boolean;
    },
  ): NodePtyProcess;
}

const nodePtyRequire = createRequire(import.meta.url);

export function resolveUnpackedModulePath(
  resolvedPath: string,
  existsSyncFn: (p: string) => boolean = fs.existsSync,
): string {
  if (
    !resolvedPath ||
    resolvedPath.includes('app.asar.unpacked') ||
    !/([\\/])app\.asar(?=[\\/]|$)/i.test(resolvedPath)
  ) {
    return resolvedPath;
  }
  const unpacked = resolvedPath.replace(
    /([\\/])app\.asar(?=[\\/]|$)/i,
    '$1app.asar.unpacked',
  );
  return existsSyncFn(unpacked) ? unpacked : resolvedPath;
}

function loadNodePty(): NodePtyModule {
  try {
    const resolved = nodePtyRequire.resolve('node-pty');
    const targetPath = resolveUnpackedModulePath(resolved);
    const mod = nodePtyRequire(targetPath) as Partial<NodePtyModule>;
    if (typeof mod.spawn !== 'function') {
      throw new Error('node-pty spawn export missing');
    }
    return mod as NodePtyModule;
  } catch (err) {
    throw unsupported(
      t('errors.hostStage.ptyModule'),
      err instanceof Error ? err.message : String(err),
    );
  }
}

const MAX_REPLAY_EVENTS = 256;
const MAX_REPLAY_BYTES = 64 * 1024;

/** 事件近似字节数：回放环按字节上限裁剪，避免长跑终端把内存吃满。 */
function approxEventBytes(evt: WorkbenchPtyEvent): number {
  return evt.type === 'data' ? Buffer.byteLength(evt.data, 'utf8') : 32;
}

type PtyEntry = { seq: number; event: WorkbenchPtyEvent };

interface PtyRecord {
  cols: number;
  rows: number;
  nextSeq: number;
  info: WorkbenchPtySessionInfo;
  proc: NodePtyProcess;
  exited: boolean;
  listeners: Set<(entry: PtyEntry) => void>;
  /**
   * 最近事件的有界回放环。**无论当前是否有订阅者都要写入**：
   * 页签拖出为独立窗时，旧订阅者退订、新订阅者（独立窗）接手，
   * 回嵌后主窗再次订阅——若只在无订阅者时缓冲，独立窗期间产生的输出
   * 会直接发给独立窗而不进环，回嵌后主窗终端就是一片空白。
   */
  bufferedEvents: PtyEntry[];
  bufferedBytes: number;
  disposables: NodePtyDisposable[];
  /**
   * 接管期间的输入/输出记录（有界环）。用于交还时把「人工接管期间发生了什么」
   * 摘要注入下一轮；未接管时不记录，避免无谓内存占用。
   */
  takeover: TakeoverRecord | null;
}

interface TakeoverRecord {
  startedAt: string;
  /** 期间用户输入（有界，保留最近 N 条）。 */
  inputs: string[];
  /** 期间输出尾部（有界字符数，保留最后一段）。 */
  outputTail: string;
}

const TAKEOVER_MAX_INPUTS = 50;
const TAKEOVER_OUTPUT_TAIL_CHARS = 8_000;

export interface PtyHostServiceOptions {
  shellDetector?: () => DetectedShell[];
  envSource?: NodeJS.ProcessEnv;
  knownSecretsProvider?: () => readonly string[];
  /** 测试注入：默认从 node_modules 加载 node-pty。 */
  nodePtyLoader?: () => NodePtyModule;
}

export type PtyBackend = 'conpty' | 'winpty' | 'pty';

/**
 * 启动 PTY；Windows 上 ConPTY 不可用时回退一次兼容后端。
 *
 * 为什么需要回退：ConPTY 依赖可用的控制台/窗口站，非交互会话、部分远程会话
 * 与安全软件拦截都会让 `spawn` 抛 "Cannot launch conpty"。此前直接抛给上层，
 * 表现为终端面板整块打不开；换成兼容后端后功能仍可用（仅排版能力略降）。
 * 只对 conpty 相关错误回退，其它启动错误照旧抛出，避免掩盖真实故障。
 */
export function spawnPtyWithFallback(
  nodePty: NodePtyModule,
  file: string,
  args: string[] | string,
  options: {
    name?: string;
    cols?: number;
    rows?: number;
    cwd?: string;
    env?: Record<string, string | undefined>;
  },
): { proc: NodePtyProcess; backend: PtyBackend } {
  const backend: PtyBackend = process.platform === 'win32' ? 'conpty' : 'pty';
  try {
    return { proc: nodePty.spawn(file, args, process.platform === 'win32'
      ? { ...options, useConptyDll: true } : options), backend };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (process.platform !== 'win32' || !/conpty/i.test(message)) {
      throw err;
    }
    const proc = nodePty.spawn(file, args, { ...options, useConpty: false });
    return { proc, backend: 'winpty' };
  }
}

export class PtyHostService {
  private readonly shellDetector: () => DetectedShell[];
  private readonly envSource?: NodeJS.ProcessEnv;
  private readonly knownSecretsProvider?: () => readonly string[];
  private readonly nodePtyLoader: () => NodePtyModule;
  private readonly sessions = new Map<string, PtyRecord>();

  constructor(options: PtyHostServiceOptions = {}) {
    this.shellDetector = options.shellDetector ?? (() => detectAvailableShells());
    this.envSource = options.envSource;
    this.knownSecretsProvider = options.knownSecretsProvider;
    this.nodePtyLoader = options.nodePtyLoader ?? loadNodePty;
  }

  getDetectedShells(): DetectedShell[] {
    return this.shellDetector();
  }

  listAvailableShellIds(): DesktopShellId[] {
    return this.getDetectedShells().map((s) => s.id);
  }

  create(
    input: WorkbenchPtyCreateInput,
    resolveDefaultCwd: (sessionId: string) => string,
  ): WorkbenchPtySessionInfo {
    const shells = this.getDetectedShells();
    const requestedShell: DesktopShellId = input.shell ?? 'powershell';
    const matchedShell = shells.find((s) => s.id === requestedShell);
    if (!matchedShell) {
      throw unsupported(
        t('errors.hostStage.ptyShellMissing', { shell: requestedShell }),
      );
    }

    const baseCwd = input.cwd?.trim()
      ? path.resolve(input.cwd.trim())
      : resolveDefaultCwd(input.sessionId);

    let stat: fs.Stats;
    try {
      stat = fs.statSync(baseCwd);
    } catch {
      throw validationError(t('errors.hostStage.ptyDirectoryMissing', { path: baseCwd }));
    }
    if (!stat.isDirectory()) {
      throw validationError(t('errors.hostStage.ptyNotDirectory', { path: baseCwd }));
    }

    const cols = clampInt(input.cols, 10, 500, 100);
    const rows = clampInt(input.rows, 5, 200, 24);
    const env = sanitizeChildEnv({
      sourceEnv: this.envSource ?? process.env,
      knownSecrets: this.knownSecretsProvider?.() ?? [],
    });

    const nodePty = this.nodePtyLoader();
    const { proc, backend } = spawnPtyWithFallback(
      nodePty,
      matchedShell.executablePath,
      matchedShell.args,
      {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: baseCwd,
        env,
      },
    );
    if (backend === 'winpty') {
      console.warn(
        '[pty-host] ConPTY 在当前会话不可用，已回退到兼容终端后端（winpty）；功能可用，排版与部分转义序列可能略降。',
      );
    }

    const ptyId = `pty_${crypto.randomUUID().replace(/-/g, '')}`;
    const info: WorkbenchPtySessionInfo = {
      ptyId,
      sessionId: input.sessionId,
      shell: matchedShell.id,
      cwd: baseCwd,
      backend,
    };

    const record: PtyRecord = {
      info,
      proc,
      exited: false,
      cols,
      rows,
      nextSeq: 1,
      listeners: new Set(),
      bufferedEvents: [],
      bufferedBytes: 0,
      disposables: [],
      takeover: null,
    };

    const dispatch = (evt: WorkbenchPtyEvent): void => {
      // 先进回放环再投递：任何时刻新加入的订阅者都要能补齐自己缺席期间的输出。
      const entry = { seq: record.nextSeq++, event: evt };
      record.bufferedEvents.push(entry);
      record.bufferedBytes += approxEventBytes(evt);
      while (
        record.bufferedEvents.length > MAX_REPLAY_EVENTS ||
        record.bufferedBytes > MAX_REPLAY_BYTES
      ) {
        const dropped = record.bufferedEvents.shift();
        if (!dropped) break;
        record.bufferedBytes -= approxEventBytes(dropped.event);
      }
      for (const listener of record.listeners) {
        try {
          listener(entry);
        } catch {
          // 单个订阅者异常不影响其他监听器与宿主生命周期
        }
      }
    };

    const dataSub = proc.onData((data) => {
      // 接管期间把输出尾部记进环，交还时作为摘要来源。
      if (record.takeover) {
        const next = record.takeover.outputTail + data;
        record.takeover.outputTail =
          next.length > TAKEOVER_OUTPUT_TAIL_CHARS
            ? next.slice(next.length - TAKEOVER_OUTPUT_TAIL_CHARS)
            : next;
      }
      dispatch({ type: 'data', ptyId, data });
    });

    const exitSub = proc.onExit(({ exitCode, signal }) => {
      record.exited = true;
      dispatch({
        type: 'exit',
        ptyId,
        exitCode,
        signal: signal ?? null,
      });
      // 保留记录短暂可读（供晚到订阅回放退出事件），或待 close/dispose 清理
    });

    record.disposables.push(dataSub, exitSub);
    this.sessions.set(ptyId, record);

    return info;
  }

  write(ptyId: string, data: string): void {
    const record = this.sessions.get(ptyId);
    if (!record) {
      throw notFound('PtySession', ptyId);
    }
    if (record.exited) {
      throw validationError(t('errors.hostStage.ptyExited', { id: ptyId }));
    }
    if (typeof data !== 'string') {
      throw validationError(t('errors.hostStage.ptyInputType'));
    }
    if (Buffer.byteLength(data, 'utf8') > MAX_PTY_WRITE_BYTES) {
      throw validationError(t('errors.hostStage.ptyInputBytes', { limit: MAX_PTY_WRITE_BYTES }));
    }
    // 接管期间记录人工输入，交还时作为摘要内容。
    if (record.takeover) {
      const trimmed = data.replace(/[\r\n]+/g, '\n').trim();
      if (trimmed) {
        record.takeover.inputs.push(trimmed.slice(0, 500));
        if (record.takeover.inputs.length > TAKEOVER_MAX_INPUTS) {
          record.takeover.inputs.shift();
        }
      }
    }
    record.proc.write(data);
  }

  /** 开始人工接管：此后输入与输出尾部都进环，直到交还。重复调用保持首次起点。 */
  startTakeover(ptyId: string): { startedAt: string } {
    const record = this.sessions.get(ptyId);
    if (!record) {
      throw notFound('PtySession', ptyId);
    }
    if (!record.takeover) {
      record.takeover = {
        startedAt: new Date().toISOString(),
        inputs: [],
        outputTail: '',
      };
    }
    return { startedAt: record.takeover.startedAt };
  }

  /**
   * 交还：结束接管并返回期间摘要（命令与输出尾部，已去掉控制字符）。
   * 未接管时返回 null，调用方据此不注入任何内容。
   */
  endTakeover(ptyId: string): {
    startedAt: string;
    endedAt: string;
    inputs: string[];
    outputTail: string;
  } | null {
    const record = this.sessions.get(ptyId);
    if (!record?.takeover) {
      return null;
    }
    const taken = record.takeover;
    record.takeover = null;
    return {
      startedAt: taken.startedAt,
      endedAt: new Date().toISOString(),
      inputs: [...taken.inputs],
      outputTail: stripAnsi(taken.outputTail).trim(),
    };
  }

  resize(ptyId: string, cols: number, rows: number): void {
    const record = this.sessions.get(ptyId);
    if (!record) {
      throw notFound('PtySession', ptyId);
    }
    if (record.exited) {
      return;
    }
    const safeCols = clampInt(cols, 10, 500, 100);
    const safeRows = clampInt(rows, 5, 200, 24);
    if (safeCols === record.cols && safeRows === record.rows) return;
    record.proc.resize(safeCols, safeRows);
    record.cols = safeCols;
    record.rows = safeRows;
  }

  close(ptyId: string): void {
    const record = this.sessions.get(ptyId);
    if (!record) {
      return;
    }
    this.terminateRecord(record);
    this.sessions.delete(ptyId);
  }

  subscribe(
    ptyId: string,
    listener: (event: WorkbenchPtyEvent) => void,
  ): () => void {
    const record = this.sessions.get(ptyId);
    if (!record) {
      throw notFound('PtySession', ptyId);
    }

    // 只在「无人订阅 → 首个订阅者」时回放整段历史：
    // 拖出/回嵌的正常时序都是先退订再订阅（记录回到无人订阅），回放照常发生；
    // 而同一 PTY 上并存多个订阅者时，后加入者不再重复收到整段历史，
    // 否则同一个终端会被回放两次、屏幕上出现两份横幅。
    const wasIdle = record.listeners.size === 0;
    const replayEntries = wasIdle ? [...record.bufferedEvents] : [];
    let lastDeliveredSeq = 0;
    let replaying = true;
    const deliver = (entry: PtyEntry) => {
      if (entry.seq <= lastDeliveredSeq) return;
      lastDeliveredSeq = entry.seq;
      try {
        listener(entry.event);
      } catch {
        // 单条回调异常不阻塞其余历史和实时输出。
      }
    };
    const receive = (entry: PtyEntry) => {
      if (replaying) replayEntries.push(entry);
      else deliver(entry);
    };
    record.listeners.add(receive);
    const sourceCols = record.cols;
    const sourceRows = record.rows;
    const boundary = (phase: 'start' | 'end') => {
      try {
        listener({ type: 'replay', phase, ptyId, cols: sourceCols, rows: sourceRows });
      } catch {
        // 边界标记异常不影响历史与实时投递
      }
    };
    // ConPTY 输出含按旧列宽寻址的控制序列，告知订阅方按源尺寸重放、排空后再 reflow。
    boundary('start');
    // 回调重入产生的输出追加在快照末尾，按序一起排空。
    for (const entry of replayEntries) deliver(entry);
    replayEntries.length = 0;
    replaying = false;
    boundary('end');

    return () => {
      record.listeners.delete(receive);
    };
  }

  getActivePtyCount(): number {
    let count = 0;
    for (const r of this.sessions.values()) {
      if (!r.exited) {
        count += 1;
      }
    }
    return count;
  }

  getPid(ptyId: string): number | null {
    return this.sessions.get(ptyId)?.proc.pid ?? null;
  }

  disposeAll(): void {
    for (const record of this.sessions.values()) {
      this.terminateRecord(record);
    }
    this.sessions.clear();
  }

  private terminateRecord(record: PtyRecord): void {
    if (!record.exited) {
      record.exited = true;
      killProcessTree(record.proc.pid);
      try {
        record.proc.kill();
      } catch {
        // ignore already terminated
      }
    }
    for (const disp of record.disposables) {
      try {
        disp.dispose();
      } catch {
        // ignore dispose error
      }
    }
    record.disposables = [];
    record.listeners.clear();
    record.bufferedEvents = [];
    record.bufferedBytes = 0;
  }
}

function clampInt(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.trunc(value)));
}
