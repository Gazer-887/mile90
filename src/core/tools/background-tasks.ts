import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import type { BackgroundTaskChangeEvent, BackgroundTaskStatus, CommandShell, JsonValue } from '../../shared/contracts.js';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import { approvalDenied, notFound, unsupported, validationError } from '../errors.js';
import type { StoragePort } from '../ports.js';
import { redactSensitiveText } from '../security/index.js';
import { validateManageTaskArgs } from './schemas.js';

export type { CommandShell, BackgroundTaskStatus };

export interface BackgroundTaskSummary {
  taskId: string;
  sessionId: string | null;
  command: string;
  shell: CommandShell;
  cwd: string;
  pid: number | null;
  status: BackgroundTaskStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  endedAt: string | null;
  stdoutLines: number;
  stderrLines: number;
}

export interface BackgroundTaskDetail extends BackgroundTaskSummary {
  stdoutTail: string;
  stderrTail: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export interface RegisterBackgroundTaskInput {
  sessionId?: string | null;
  command: string;
  shell: CommandShell;
  cwd: string;
  child: ChildProcess;
}

/**
 * 后台任务结束事件（M12-1）。
 *
 * 字段刻意收窄到「唤醒主会话真正需要的」：`taskId` 用来精确匹配 `cancel_token`，
 * `exitCode` 与尾部摘要是给模型看的线索。命令文本已脱敏，输出尾部限 20 行——
 * 不把整个缓冲区塞进唤醒提示词里。
 */
export interface BackgroundTaskFinishedEvent {
  taskId: string;
  sessionId: string | null;
  status: BackgroundTaskStatus;
  exitCode: number | null;
  command: string;
  outputTail: string;
}

const DEFAULT_MAX_BUFFER_LINES = 1_000;
const DEFAULT_MAX_BUFFER_CHARS = 128 * 1024;
const DEFAULT_MAX_FINISHED_TASKS = 64;
const DEFAULT_TAIL_LINES = 100;
const HARD_MAX_TAIL_LINES = 1_000;

/**
 * 有界环形行缓冲：同时受最大行数与最大字符数约束，避免后台任务输出刷爆内存。
 * 保留尚未换行的尾部片段，确保 REPL 提示符或无尾随换行的输出也能立即可见。
 */
class RingLineBuffer {
  private readonly lines: string[] = [];
  private partial = '';
  private totalChars = 0;
  private truncated = false;
  private readonly maxLines: number;
  private readonly maxChars: number;

  constructor(maxLines = DEFAULT_MAX_BUFFER_LINES, maxChars = DEFAULT_MAX_BUFFER_CHARS) {
    this.maxLines = maxLines;
    this.maxChars = maxChars;
  }

  push(chunk: string): void {
    if (!chunk) return;
    const normalized = chunk.replace(/\r\n/g, '\n');
    const combined = this.partial + normalized;
    const parts = combined.split('\n');
    this.partial = parts.pop() ?? '';
    for (const line of parts) {
      this.lines.push(line);
      this.totalChars += line.length + 1;
    }
    this.trim();
  }

  private trim(): void {
    if (this.partial.length > this.maxChars) {
      this.partial = this.partial.slice(this.partial.length - this.maxChars);
      this.truncated = true;
    }
    while (
      this.lines.length > 0 &&
      (this.lines.length > this.maxLines || this.totalChars + this.partial.length > this.maxChars)
    ) {
      const removed = this.lines.shift();
      if (removed !== undefined) {
        this.totalChars = Math.max(0, this.totalChars - (removed.length + 1));
      }
      this.truncated = true;
    }
  }

  lineCount(): number {
    return this.lines.length + (this.partial.length > 0 ? 1 : 0);
  }

  tail(tailLines = DEFAULT_TAIL_LINES): { text: string; totalLines: number; truncated: boolean } {
    const count = Math.min(HARD_MAX_TAIL_LINES, Math.max(1, Math.trunc(tailLines)));
    const all = this.partial.length > 0 ? [...this.lines, this.partial] : [...this.lines];
    const sliced = all.slice(-count);
    return {
      text: redactSensitiveText(sliced.join('\n')).text,
      totalLines: all.length,
      truncated: this.truncated || all.length > sliced.length,
    };
  }
}

interface InternalTaskRecord {
  taskId: string;
  sessionId: string | null;
  command: string;
  shell: CommandShell;
  cwd: string;
  pid: number | null;
  status: BackgroundTaskStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  endedAt: string | null;
  killRequested: boolean;
  /**
   * 结束回调只跑一次的幂等锁（M12-1）。
   *
   * `error` 与 `close` 可能先后触发（进程先报错再关闭），`kill` 之后 `close` 也会来；
   * 不加锁就会把同一次结束通知发两遍——后台任务完成会按 `cancel_token` 唤醒主会话，
   * 唤醒两遍等于把模型叫醒两次。
   */
  finishedNotified: boolean;
  child: ChildProcess;
  stdout: RingLineBuffer;
  stderr: RingLineBuffer;
}

function terminateChildProcessTree(child: ChildProcess, pid: number | null): void {
  if (process.platform === 'win32' && pid !== null && pid > 0) {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.unref?.();
    } catch {
      // ignore taskkill spawn failure and fall back to child.kill
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // ignore already-exited child
  }
}

export class BackgroundTaskManager {
  private readonly tasks = new Map<string, InternalTaskRecord>();
  private readonly clock: ClockPort;
  private readonly maxBufferLines: number;
  private readonly maxBufferChars: number;
  private readonly maxFinishedTasks: number;
  /**
   * 任务结束通知（M12-1）：宿主据此按 `cancel_token` 精确取消主会话定时器。
   *
   * 三个来源（error / close / 主动 kill）共用一个幂等闸门，保证一次结束只通知一次——
   * 通知两遍等于把模型叫醒两次。
   */
  private onFinished: ((event: BackgroundTaskFinishedEvent) => void) | undefined;

  constructor(options?: {
    clock?: ClockPort;
    maxBufferLines?: number;
    maxBufferChars?: number;
    maxFinishedTasks?: number;
    onFinished?: (event: BackgroundTaskFinishedEvent) => void;
  }) {
    this.clock = options?.clock ?? systemClock;
    this.maxBufferLines = options?.maxBufferLines ?? DEFAULT_MAX_BUFFER_LINES;
    this.maxBufferChars = options?.maxBufferChars ?? DEFAULT_MAX_BUFFER_CHARS;
    this.maxFinishedTasks = options?.maxFinishedTasks ?? DEFAULT_MAX_FINISHED_TASKS;
    this.onFinished = options?.onFinished;
  }

  /**
   * 结束回调晚绑定（M12-1）。
   *
   * 为什么不是构造入参：回调要指向 SessionService，而 SessionService 在引导函数之后才建好。
   * 晚绑定前注册的回调为空，行为与本包之前一致。
   */
  attachFinishedListener(listener: ((event: BackgroundTaskFinishedEvent) => void) | null): void {
    this.onFinished = listener ?? undefined;
  }

  private readonly changeListeners = new Set<(event: BackgroundTaskChangeEvent) => void>();

  subscribe(listener: (event: BackgroundTaskChangeEvent) => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  private emitChange(type: BackgroundTaskChangeEvent['type'], record: InternalTaskRecord): void {
    const { taskId, sessionId, status, exitCode, signal, startedAt, endedAt, command } = record;
    for (const listener of this.changeListeners) {
      try {
        listener({ type, taskId, sessionId, status, exitCode, signal, startedAt, endedAt, command });
      } catch {
        // 界面订阅失败不能阻断任务收尾或定时唤醒。
      }
    }
  }

  register(input: RegisterBackgroundTaskInput): BackgroundTaskSummary {
    const taskId = `task_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const record: InternalTaskRecord = {
      taskId,
      sessionId: input.sessionId ?? null,
      command: redactSensitiveText(input.command).text,
      shell: input.shell,
      cwd: input.cwd,
      pid: typeof input.child.pid === 'number' ? input.child.pid : null,
      status: 'running',
      exitCode: null,
      signal: null,
      startedAt: this.clock.nowIso(),
      endedAt: null,
      killRequested: false,
      finishedNotified: false,
      child: input.child,
      stdout: new RingLineBuffer(this.maxBufferLines, this.maxBufferChars),
      stderr: new RingLineBuffer(this.maxBufferLines, this.maxBufferChars),
    };

    input.child.stdout?.on('data', (chunk: Buffer | string) => {
      record.stdout.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });

    input.child.stderr?.on('data', (chunk: Buffer | string) => {
      record.stderr.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });

    /**
     * 结束统一走一个闸门：三个来源（error / close / 主动 kill）都可能触发，
     * 但状态收敛与「任务结束了」通知只能发生一次。
     */
    const finishOnce = (patch: {
      exitCode?: number | null;
      signal?: string | null;
      errorText?: string;
    }): void => {
      if (record.finishedNotified) return;
      record.finishedNotified = true;
      if (patch.errorText) record.stderr.push(patch.errorText);
      if (patch.exitCode !== undefined) record.exitCode = patch.exitCode;
      if (patch.signal !== undefined) record.signal = patch.signal;
      if (record.status === 'running') {
        record.status = record.killRequested ? 'killed' : 'exited';
        record.endedAt = this.clock.nowIso();
      }
      this.pruneFinished();
      // 结束回调：主会话据此按 cancel_token 精确取消定时器（不重复、不误杀别人的闹钟）。
      this.emitChange('finished', record);
      this.onFinished?.({
        taskId,
        sessionId: record.sessionId,
        status: record.status,
        exitCode: record.exitCode,
        command: record.command,
        outputTail: record.stdout.tail(20).text,
      });
    };

    input.child.once('error', (err) => {
      finishOnce({ errorText: `[process error] ${err.message}\n` });
    });

    input.child.once('close', (code, signal) => {
      finishOnce({ exitCode: typeof code === 'number' ? code : null, signal: signal ?? null });
    });

    this.tasks.set(taskId, record);
    this.emitChange('started', record);
    return this.toSummary(record);
  }

  list(options?: { sessionId?: string }): BackgroundTaskSummary[] {
    const items: BackgroundTaskSummary[] = [];
    for (const record of this.tasks.values()) {
      if (options?.sessionId && record.sessionId !== options.sessionId) {
        continue;
      }
      items.push(this.toSummary(record));
    }
    return items;
  }

  runningCount(options?: { sessionId?: string }): number {
    let count = 0;
    for (const record of this.tasks.values()) {
      if (options?.sessionId && record.sessionId !== options.sessionId) {
        continue;
      }
      if (record.status === 'running') {
        count += 1;
      }
    }
    return count;
  }

  getStatus(taskId: string, tailLines = DEFAULT_TAIL_LINES): BackgroundTaskDetail {
    const record = this.tasks.get(taskId);
    if (!record) {
      throw notFound('BackgroundTask', taskId);
    }
    const out = record.stdout.tail(tailLines);
    const err = record.stderr.tail(tailLines);
    return {
      ...this.toSummary(record),
      stdoutTail: out.text,
      stderrTail: err.text,
      stdoutTruncated: out.truncated,
      stderrTruncated: err.truncated,
    };
  }

  sendInput(
    taskId: string,
    input: string,
  ): { ok: true; taskId: string; bytesWritten: number } {
    const record = this.tasks.get(taskId);
    if (!record) {
      throw notFound('BackgroundTask', taskId);
    }
    if (record.status !== 'running') {
      throw validationError(`后台任务 ${taskId} 已结束（${record.status}），无法写入标准输入`);
    }
    const stdin = record.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw validationError(`后台任务 ${taskId} 的标准输入不可写`);
    }
    const bytesWritten = Buffer.byteLength(input, 'utf8');
    stdin.write(input, 'utf8');
    return { ok: true, taskId, bytesWritten };
  }

  kill(taskId: string): BackgroundTaskSummary {
    const record = this.tasks.get(taskId);
    if (!record) {
      throw notFound('BackgroundTask', taskId);
    }
    if (record.status === 'running') {
      record.killRequested = true;
      record.status = 'killed';
      record.endedAt = this.clock.nowIso();
      terminateChildProcessTree(record.child, record.pid);
      this.pruneFinished();
      // 主动 kill 也要通知一次：等着它的定时器该被取消，而不是傻等到点。
      // 幂等锁保证后续的 close 不会再发第二遍。
      if (!record.finishedNotified) {
        record.finishedNotified = true;
        this.emitChange('finished', record);
        this.onFinished?.({
          taskId: record.taskId,
          sessionId: record.sessionId,
          status: record.status,
          exitCode: record.exitCode,
          command: record.command,
          outputTail: record.stdout.tail(20).text,
        });
      }
    }
    return this.toSummary(record);
  }

  disposeAll(): void {
    for (const record of this.tasks.values()) {
      if (record.status === 'running') {
        record.killRequested = true;
        record.status = 'killed';
        record.endedAt = this.clock.nowIso();
        // 销毁不发结束通知：进程都要走了，唤醒主会话没有意义。
        // 置锁是为了让随后可能到达的 close 回调也别再发。
        record.finishedNotified = true;
        terminateChildProcessTree(record.child, record.pid);
      }
    }
  }

  private toSummary(record: InternalTaskRecord): BackgroundTaskSummary {
    return {
      taskId: record.taskId,
      sessionId: record.sessionId,
      command: record.command,
      shell: record.shell,
      cwd: record.cwd,
      pid: record.pid,
      status: record.status,
      exitCode: record.exitCode,
      signal: record.signal,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      stdoutLines: record.stdout.lineCount(),
      stderrLines: record.stderr.lineCount(),
    };
  }

  private pruneFinished(): void {
    const finishedIds: string[] = [];
    for (const [id, record] of this.tasks.entries()) {
      if (record.status !== 'running') {
        finishedIds.push(id);
      }
    }
    const excess = finishedIds.length - this.maxFinishedTasks;
    for (let i = 0; i < excess; i += 1) {
      const id = finishedIds[i];
      if (id) this.tasks.delete(id);
    }
  }
}

function toJsonSummary(task: BackgroundTaskSummary): Record<string, JsonValue> {
  return {
    taskId: task.taskId,
    sessionId: task.sessionId,
    command: task.command,
    shell: task.shell,
    cwd: task.cwd,
    pid: task.pid,
    status: task.status,
    exitCode: task.exitCode,
    signal: task.signal,
    startedAt: task.startedAt,
    endedAt: task.endedAt,
    stdoutLines: task.stdoutLines,
    stderrLines: task.stderrLines,
  };
}

export async function runManageTaskTool(
  runtime: {
    backgroundTasks: BackgroundTaskManager;
    storage?: Pick<StoragePort, 'getSession'>;
    /** 主会话定时唤醒服务（M12-1）；缺省时 list_timers/cancel_timer 明确报未接入。 */
    sessionTimers?: {
      list(sessionId: string): readonly {
        id: string; prompt: string; reason: string | null; fireAt: string; status: string;
      }[];
      cancel(timerId: string): { id: string; status: string } | null;
    } | null;
  },
  rawArgs: unknown,
  context: { sessionId: string },
): Promise<JsonValue> {
  const args = validateManageTaskArgs(rawArgs);

  const assertTaskSessionAccess = (taskSessionId: string | null, taskId: string): void => {
    if (taskSessionId !== null && taskSessionId !== context.sessionId) {
      throw approvalDenied(
        `禁止跨会话访问或操控其他会话的后台任务：${taskId}`,
        taskId,
      );
    }
  };

  if (args.action === 'send_input' || args.action === 'kill' || args.action === 'cancel_timer') {
    const session = runtime.storage?.getSession(context.sessionId);
    if (!session) {
      throw approvalDenied('无法核实当前会话权限（storage 未就绪或会话不存在），拒绝控制或终止后台任务');
    }
    if (session.permissionMode === 'readOnly') {
      throw approvalDenied('当前会话处于只读规划模式（readOnly），禁止控制或终止后台任务');
    }
    if (session.workMode === 'plan') {
      throw approvalDenied('当前会话处于计划模式，禁止控制或终止后台任务');
    }
  }

  switch (args.action) {
    case 'list': {
      const tasks = runtime.backgroundTasks.list({ sessionId: context.sessionId });
      return {
        ok: true,
        tasks: tasks.map(toJsonSummary),
        totalCount: tasks.length,
        runningCount: tasks.filter((t) => t.status === 'running').length,
      };
    }
    case 'status': {
      const task = runtime.backgroundTasks.getStatus(args.taskId!, args.tailLines);
      assertTaskSessionAccess(task.sessionId, args.taskId!);
      return {
        ok: true,
        task: {
          ...toJsonSummary(task),
          stdoutTail: task.stdoutTail,
          stderrTail: task.stderrTail,
          stdoutTruncated: task.stdoutTruncated,
          stderrTruncated: task.stderrTruncated,
        },
      };
    }
    case 'send_input': {
      const task = runtime.backgroundTasks.getStatus(args.taskId!, 1);
      assertTaskSessionAccess(task.sessionId, args.taskId!);
      return runtime.backgroundTasks.sendInput(args.taskId!, args.input!);
    }
    case 'kill': {
      const existing = runtime.backgroundTasks.getStatus(args.taskId!, 1);
      assertTaskSessionAccess(existing.sessionId, args.taskId!);
      const task = runtime.backgroundTasks.kill(args.taskId!);
      return {
        ok: true,
        task: toJsonSummary(task),
      };
    }
    case 'list_timers': {
      if (!runtime.sessionTimers) {
        throw unsupported('主会话定时唤醒（当前运行环境未接入）');
      }
      const timers = runtime.sessionTimers.list(context.sessionId);
      return {
        ok: true,
        timers: timers.map((timer) => ({
          id: timer.id,
          prompt: timer.prompt,
          reason: timer.reason,
          fireAt: timer.fireAt,
          status: timer.status,
        })),
        totalCount: timers.length,
      };
    }
    case 'cancel_timer': {
      if (!runtime.sessionTimers) {
        throw unsupported('主会话定时唤醒（当前运行环境未接入）');
      }
      if (!runtime.sessionTimers.list(context.sessionId).some(timer => timer.id === args.timerId)) {
        throw notFound('SessionTimer', args.timerId!);
      }
      const cancelled = runtime.sessionTimers.cancel(args.timerId!);
      if (!cancelled) {
        throw notFound('SessionTimer', args.timerId!);
      }
      return { ok: true, timer: cancelled };
    }
  }
}
