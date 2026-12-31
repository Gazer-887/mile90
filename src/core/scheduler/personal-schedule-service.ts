import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PERMISSION_MODES,
  PERSONAL_SCHEDULE_KINDS,
  type PermissionMode,
  type PersonalScheduleOverview,
  type PersonalScheduleRun,
  type PersonalScheduleSpec,
  type PersonalScheduleTask,
  type SavePersonalScheduleInput,
} from '../../shared/contracts.js';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import { notFound, validationError } from '../errors.js';

const MAX_RUN_HISTORY = 200;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const CRON_MAX_SEARCH_MINUTES = 366 * 24 * 60 * 4; // 覆盖闰年 2 月 29 日

export interface PersonalScheduleExecuteContext {
  trigger: 'schedule' | 'manual';
  runId: string;
  attachSession?: (sessionId: string) => void;
}

export interface PersonalScheduleExecuteResult {
  sessionId?: string | null;
  summary?: string | null;
  status?: Exclude<PersonalScheduleRun['status'], 'running'>;
  error?: string | null;
}

export type PersonalScheduleExecutor = (
  task: PersonalScheduleTask,
  ctx: PersonalScheduleExecuteContext,
) => Promise<PersonalScheduleExecuteResult | void>;

export interface ScheduleWakeLock {
  acquire(): () => void;
  setEnabled(enabled: boolean): void;
  isActive(): boolean;
  dispose(): void;
}

export interface PersonalScheduleServiceOptions {
  wakeLock?: ScheduleWakeLock;
  dataDir: string;
  clock?: ClockPort;
  pollIntervalMs?: number;
  onOverlapSkipped?: (task: PersonalScheduleTask, trigger: 'schedule' | 'manual') => void;
}

interface ParsedCronFields {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

function writeJsonAtomically(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `${path.basename(filePath)}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`,
  );
  const content = `${JSON.stringify(data, null, 2)}\n`;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

function readJsonArraySafe<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function parseTimeOfDay(raw: string | undefined): { hour: number; minute: number; normalized: string } {
  if (typeof raw !== 'string') {
    throw validationError('每日/每周定时任务必须指定 HH:mm 格式的触发时间');
  }
  const trimmed = raw.trim();
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(trimmed);
  if (!match) {
    throw validationError(`触发时间格式无效（应为 HH:mm）：${raw}`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return {
    hour,
    minute,
    normalized: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

function parseCronField(
  token: string,
  min: number,
  max: number,
  fieldLabel: string,
  allowSevenAsZero = false,
): { values: Set<number>; isWildcard: boolean } {
  const trimmed = token.trim();
  if (!trimmed) {
    throw validationError(`Cron 表达式${fieldLabel}字段不能为空`);
  }
  if (trimmed === '*') {
    const all = new Set<number>();
    for (let i = min; i <= max; i += 1) {
      all.add(allowSevenAsZero && i === 7 ? 0 : i);
    }
    return { values: all, isWildcard: true };
  }

  const values = new Set<number>();
  const parts = trimmed.split(',');
  for (const part of parts) {
    const seg = part.trim();
    if (!seg) {
      throw validationError(`Cron 表达式${fieldLabel}字段包含空片段：${token}`);
    }
    const slashParts = seg.split('/');
    if (slashParts.length > 2) {
      throw validationError(`Cron 表达式${fieldLabel}字段步长语法无效：${seg}`);
    }
    const rangeExpr = slashParts[0]!;
    let step = 1;
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1]!)) {
        throw validationError(`Cron 表达式${fieldLabel}字段步长必须为正整数：${seg}`);
      }
      step = Number(slashParts[1]);
      if (step < 1) {
        throw validationError(`Cron 表达式${fieldLabel}字段步长必须 >= 1：${seg}`);
      }
    }

    let rangeStart: number;
    let rangeEnd: number;
    if (rangeExpr === '*') {
      rangeStart = min;
      rangeEnd = max;
    } else if (rangeExpr.includes('-')) {
      const dashParts = rangeExpr.split('-');
      if (dashParts.length !== 2 || !/^\d+$/.test(dashParts[0]!) || !/^\d+$/.test(dashParts[1]!)) {
        throw validationError(`Cron 表达式${fieldLabel}字段范围语法无效：${seg}`);
      }
      rangeStart = Number(dashParts[0]);
      rangeEnd = Number(dashParts[1]);
      if (rangeStart > rangeEnd) {
        throw validationError(`Cron 表达式${fieldLabel}字段范围起止倒置：${seg}`);
      }
    } else {
      if (!/^\d+$/.test(rangeExpr)) {
        throw validationError(`Cron 表达式${fieldLabel}字段数值无效：${seg}`);
      }
      rangeStart = Number(rangeExpr);
      rangeEnd = slashParts.length === 2 ? max : rangeStart;
    }

    if (rangeStart < min || rangeEnd > max) {
      throw validationError(
        `Cron 表达式${fieldLabel}字段超出范围 [${min}, ${max}]：${seg}`,
      );
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      values.add(allowSevenAsZero && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) {
    throw validationError(`Cron 表达式${fieldLabel}字段未匹配任何有效值：${token}`);
  }
  return { values, isWildcard: false };
}

export function parseCronExpression(expr: string): ParsedCronFields {
  if (typeof expr !== 'string' || !expr.trim()) {
    throw validationError('Cron 表达式不能为空');
  }
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw validationError(`Cron 表达式必须为标准 5 段（分 时 日 月 周），当前为 ${fields.length} 段`);
  }
  const minuteField = parseCronField(fields[0]!, 0, 59, '分钟');
  const hourField = parseCronField(fields[1]!, 0, 23, '小时');
  const domField = parseCronField(fields[2]!, 1, 31, '日期');
  const monthField = parseCronField(fields[3]!, 1, 12, '月份');
  const dowField = parseCronField(fields[4]!, 0, 7, '星期', true);

  return {
    minutes: minuteField.values,
    hours: hourField.values,
    daysOfMonth: domField.values,
    months: monthField.values,
    daysOfWeek: dowField.values,
    domWildcard: domField.isWildcard,
    dowWildcard: dowField.isWildcard,
  };
}

export function validatePersonalScheduleSpec(raw: PersonalScheduleSpec): PersonalScheduleSpec {
  if (!raw || typeof raw !== 'object') {
    throw validationError('调度规则不能为空');
  }
  if (!(PERSONAL_SCHEDULE_KINDS as readonly string[]).includes(raw.kind)) {
    throw validationError(`不支持的调度类型：${String(raw.kind)}`);
  }

  if (raw.kind === 'interval') {
    const minutes = raw.intervalMinutes;
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
      throw validationError('间隔调度 intervalMinutes 必须为 1..10080 的整数分钟');
    }
    return { kind: 'interval', intervalMinutes: minutes };
  }

  if (raw.kind === 'daily') {
    const parsed = parseTimeOfDay(raw.timeOfDay);
    return { kind: 'daily', timeOfDay: parsed.normalized };
  }

  if (raw.kind === 'weekly') {
    const parsed = parseTimeOfDay(raw.timeOfDay);
    if (!Array.isArray(raw.daysOfWeek) || raw.daysOfWeek.length === 0) {
      throw validationError('每周调度必须至少选择一天（daysOfWeek 0..6）');
    }
    const normalizedDays = Array.from(
      new Set(
        raw.daysOfWeek.map((d) => {
          if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > 6) {
            throw validationError(`每周调度星期值无效（应为 0..6）：${String(d)}`);
          }
          return d;
        }),
      ),
    ).sort((a, b) => a - b);
    return {
      kind: 'weekly',
      timeOfDay: parsed.normalized,
      daysOfWeek: normalizedDays,
    };
  }

  const cronExpr = typeof raw.cronExpr === 'string' ? raw.cronExpr.trim() : '';
  parseCronExpression(cronExpr);
  return { kind: 'cron', cronExpr };
}

export function computeNextRunAt(spec: PersonalScheduleSpec, fromDate: Date): string {
  const validated = validatePersonalScheduleSpec(spec);
  const fromMs = fromDate.getTime();

  if (validated.kind === 'interval') {
    return new Date(fromMs + validated.intervalMinutes! * 60_000).toISOString();
  }

  if (validated.kind === 'daily') {
    const { hour, minute } = parseTimeOfDay(validated.timeOfDay);
    const candidate = new Date(
      fromDate.getFullYear(),
      fromDate.getMonth(),
      fromDate.getDate(),
      hour,
      minute,
      0,
      0,
    );
    if (candidate.getTime() <= fromMs) {
      candidate.setDate(candidate.getDate() + 1);
    }
    return candidate.toISOString();
  }

  if (validated.kind === 'weekly') {
    const { hour, minute } = parseTimeOfDay(validated.timeOfDay);
    const allowedDays = new Set(validated.daysOfWeek ?? []);
    for (let dayOffset = 0; dayOffset <= 7; dayOffset += 1) {
      const candidate = new Date(
        fromDate.getFullYear(),
        fromDate.getMonth(),
        fromDate.getDate() + dayOffset,
        hour,
        minute,
        0,
        0,
      );
      if (candidate.getTime() > fromMs && allowedDays.has(candidate.getDay())) {
        return candidate.toISOString();
      }
    }
    throw validationError('无法计算每周任务的下次执行时间');
  }

  const parsedCron = parseCronExpression(validated.cronExpr!);
  // 从下一整分钟开始搜索
  const cursor = new Date(
    fromDate.getFullYear(),
    fromDate.getMonth(),
    fromDate.getDate(),
    fromDate.getHours(),
    fromDate.getMinutes() + 1,
    0,
    0,
  );

  for (let i = 0; i < CRON_MAX_SEARCH_MINUTES; i += 1) {
    const month = cursor.getMonth() + 1;
    const dom = cursor.getDate();
    const dow = cursor.getDay();
    const hour = cursor.getHours();
    const minute = cursor.getMinutes();

    const monthMatch = parsedCron.months.has(month);
    const domMatch = parsedCron.daysOfMonth.has(dom);
    const dowMatch = parsedCron.daysOfWeek.has(dow);
    const dayMatch =
      !parsedCron.domWildcard && !parsedCron.dowWildcard
        ? domMatch || dowMatch
        : domMatch && dowMatch;

    if (monthMatch && dayMatch && parsedCron.hours.has(hour) && parsedCron.minutes.has(minute)) {
      return cursor.toISOString();
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }

  throw validationError(`Cron 表达式在未来 4 年内无有效触发时间：${validated.cronExpr}`);
}

export class PersonalScheduleService {
  private readonly schedulesDir: string;
  private readonly tasksFilePath: string;
  private readonly runsFilePath: string;
  private readonly clock: ClockPort;
  private readonly pollIntervalMs: number;
  private readonly wakeLock?: ScheduleWakeLock;
  private readonly onOverlapSkipped?: (
    task: PersonalScheduleTask,
    trigger: 'schedule' | 'manual',
  ) => void;

  private tasks: PersonalScheduleTask[] = [];
  private runs: PersonalScheduleRun[] = [];
  private readonly runningTaskIds = new Set<string>();
  private readonly overlapSkipCounts = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private executor: PersonalScheduleExecutor | null = null;
  private tickInFlight: Promise<void> | null = null;
  private writesFrozen = false;

  constructor(options: PersonalScheduleServiceOptions) {
    this.schedulesDir = path.join(options.dataDir, 'schedules');
    this.tasksFilePath = path.join(this.schedulesDir, 'tasks.json');
    this.runsFilePath = path.join(this.schedulesDir, 'runs.json');
    this.clock = options.clock ?? systemClock;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.onOverlapSkipped = options.onOverlapSkipped;
    this.wakeLock = options.wakeLock;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    const loadedTasks = readJsonArraySafe<PersonalScheduleTask>(this.tasksFilePath);
    let dirty = false;
    // 启动恢复：任何上次进程遗留的 running 状态修正为 failed（进程已重启中断）
    this.tasks = loadedTasks.map((task) => {
      if (task.lastStatus === 'running') {
        dirty = true;
        return {
          ...task,
          lastStatus: 'failed',
          lastError: task.lastError ?? '上次运行因应用退出而中断',
        };
      }
      return task;
    });

    const loadedRuns = readJsonArraySafe<PersonalScheduleRun>(this.runsFilePath);
    this.runs = loadedRuns
      .map((run) => {
        if (run.status === 'running') {
          dirty = true;
          return {
            ...run,
            status: 'failed' as const,
            finishedAt: run.finishedAt ?? this.clock.nowIso(),
            error: run.error ?? '上次运行因应用退出而中断',
          };
        }
        return run;
      })
      .slice(0, MAX_RUN_HISTORY);

    if (dirty) {
      this.persistTasks();
      this.persistRuns();
    }
  }

  private assertWritesNotFrozen(action = '写入定时任务数据'): void {
    if (this.writesFrozen) {
      throw validationError(`定时任务调度器已冻结写入，拒绝${action}`);
    }
  }

  private persistTasks(): void {
    this.assertWritesNotFrozen('写入 tasks.json');
    writeJsonAtomically(this.tasksFilePath, this.tasks);
  }

  private persistRuns(): void {
    this.assertWritesNotFrozen('写入 runs.json');
    writeJsonAtomically(this.runsFilePath, this.runs.slice(0, MAX_RUN_HISTORY));
  }

  getActiveRunCount(): number {
    return this.runningTaskIds.size;
  }

  isWritesFrozen(): boolean {
    return this.writesFrozen;
  }

  freezeWrites(): void {
    this.writesFrozen = true;
    this.stop();
  }

  unfreezeWrites(): void {
    this.writesFrozen = false;
  }

  listTasks(): PersonalScheduleTask[] {
    return this.tasks.map((t) => ({ ...t, schedule: { ...t.schedule } }));
  }

  listRuns(): PersonalScheduleRun[] {
    return this.runs.map((r) => ({ ...r }));
  }

  getOverview(): PersonalScheduleOverview {
    return {
      tasks: this.listTasks(),
      runs: this.listRuns(),
      ...(this.wakeLock ? { keepAwakeActive: this.wakeLock.isActive() } : {}),
    };
  }

  isTaskRunning(taskId: string): boolean {
    return this.runningTaskIds.has(taskId);
  }

  getOverlapSkipCount(taskId: string): number {
    return this.overlapSkipCounts.get(taskId) ?? 0;
  }

  saveTask(input: SavePersonalScheduleInput): PersonalScheduleTask {
    this.assertWritesNotFrozen('保存定时任务');
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) {
      throw validationError('定时任务名称不能为空');
    }
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt) {
      throw validationError('定时任务提示词（prompt）不能为空');
    }
    if (!(PERMISSION_MODES as readonly string[]).includes(input.permissionMode)) {
      throw validationError(`无效的权限档位：${String(input.permissionMode)}`);
    }

    const validatedSchedule = validatePersonalScheduleSpec(input.schedule);
    const now = new Date(this.clock.nowMs());
    const nowIso = now.toISOString();
    const enabled = input.enabled !== false;
    const nextRunAt = enabled ? computeNextRunAt(validatedSchedule, now) : null;

    if (input.id) {
      const idx = this.tasks.findIndex((t) => t.id === input.id);
      if (idx === -1) {
        throw notFound('PersonalScheduleTask', input.id);
      }
      const existing = this.tasks[idx]!;
      const updated: PersonalScheduleTask = {
        ...existing,
        name,
        enabled,
        projectId: input.projectId ?? null,
        workspaceRoot: input.workspaceRoot ?? null,
        prompt,
        providerId: input.providerId ?? null,
        modelId: input.modelId ?? null,
        permissionMode: input.permissionMode as PermissionMode,
        schedule: validatedSchedule,
        nextRunAt,
        updatedAt: nowIso,
      };
      this.tasks[idx] = updated;
      this.persistTasks();
      return { ...updated, schedule: { ...updated.schedule } };
    }

    const created: PersonalScheduleTask = {
      id: `sched_${crypto.randomUUID().replace(/-/g, '')}`,
      name,
      enabled,
      projectId: input.projectId ?? null,
      workspaceRoot: input.workspaceRoot ?? null,
      prompt,
      providerId: input.providerId ?? null,
      modelId: input.modelId ?? null,
      permissionMode: input.permissionMode as PermissionMode,
      schedule: validatedSchedule,
      lastRunAt: null,
      nextRunAt,
      lastStatus: 'idle',
      lastSessionId: null,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.tasks.unshift(created);
    this.persistTasks();
    return { ...created, schedule: { ...created.schedule } };
  }

  deleteTask(id: string): { deleted: boolean } {
    this.assertWritesNotFrozen('删除定时任务');
    const idx = this.tasks.findIndex((t) => t.id === id);
    if (idx === -1) {
      return { deleted: false };
    }
    this.tasks.splice(idx, 1);
    this.persistTasks();
    return { deleted: true };
  }

  toggleTask(id: string, enabled: boolean): PersonalScheduleTask {
    this.assertWritesNotFrozen('切换定时任务状态');
    const idx = this.tasks.findIndex((t) => t.id === id);
    if (idx === -1) {
      throw notFound('PersonalScheduleTask', id);
    }
    const existing = this.tasks[idx]!;
    const now = new Date(this.clock.nowMs());
    const updated: PersonalScheduleTask = {
      ...existing,
      enabled,
      nextRunAt: enabled ? computeNextRunAt(existing.schedule, now) : null,
      updatedAt: now.toISOString(),
    };
    this.tasks[idx] = updated;
    this.persistTasks();
    return { ...updated, schedule: { ...updated.schedule } };
  }

  start(onExecute: PersonalScheduleExecutor, options?: { pollIntervalMs?: number }): void {
    if (this.writesFrozen) {
      return;
    }
    this.executor = onExecute;
    if (this.timer) {
      return;
    }
    const intervalMs = options?.pollIntervalMs ?? this.pollIntervalMs;
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, intervalMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.executor = null;
  }

  setKeepAwake(enabled: boolean): void {
    this.wakeLock?.setEnabled(enabled);
  }

  dispose(): void {
    this.stop();
    this.wakeLock?.dispose();
  }

  async tick(): Promise<void> {
    if (this.writesFrozen || !this.executor) {
      return;
    }
    if (this.tickInFlight) {
      return this.tickInFlight;
    }

    const runTick = async (): Promise<void> => {
      if (this.writesFrozen || !this.executor) {
        return;
      }
      const now = new Date(this.clock.nowMs());
      const nowMs = now.getTime();
      const dueTaskIds: string[] = [];

      for (const task of this.tasks) {
        if (!task.enabled || !task.nextRunAt) {
          continue;
        }
        const nextMs = Date.parse(task.nextRunAt);
        if (Number.isFinite(nextMs) && nextMs <= nowMs) {
          dueTaskIds.push(task.id);
        }
      }

      for (const taskId of dueTaskIds) {
        if (this.writesFrozen || !this.executor) {
          break;
        }
        const task = this.tasks.find((t) => t.id === taskId);
        if (!task?.enabled || !task.nextRunAt || !(Date.parse(task.nextRunAt) <= this.clock.nowMs())) continue;
        if (this.runningTaskIds.has(task.id) || task.lastStatus === 'running') {
          this.recordOverlapSkip(task, 'schedule');
          continue;
        }
        await this.executeTask(task.id, 'schedule', this.executor);
      }
    };

    this.tickInFlight = runTick().finally(() => {
      this.tickInFlight = null;
    });
    return this.tickInFlight;
  }

  async runNow(id: string, overrideExecutor?: PersonalScheduleExecutor): Promise<PersonalScheduleRun> {
    this.assertWritesNotFrozen('立即执行定时任务');
    const task = this.tasks.find((t) => t.id === id);
    if (!task) {
      throw notFound('PersonalScheduleTask', id);
    }
    if (this.runningTaskIds.has(task.id) || task.lastStatus === 'running') {
      this.recordOverlapSkip(task, 'manual');
      throw validationError(`定时任务「${task.name}」正在运行中，已阻止并发重入`);
    }
    const exec = overrideExecutor ?? this.executor;
    if (!exec) {
      throw validationError('定时任务执行器尚未就绪，无法立即试跑');
    }
    return this.executeTask(task.id, 'manual', exec);
  }

  private recordOverlapSkip(task: PersonalScheduleTask, trigger: 'schedule' | 'manual'): void {
    this.overlapSkipCounts.set(task.id, (this.overlapSkipCounts.get(task.id) ?? 0) + 1);
    this.onOverlapSkipped?.({ ...task, schedule: { ...task.schedule } }, trigger);
  }

  /** 宿主已落库停止后同步收尾，避免等待拒绝退出的执行器。 */
  flushStoppedSessions(isStopped: (sessionId: string) => boolean): void {
    if (this.writesFrozen) return;
    for (const run of this.runs) {
      if (run.status === 'running' && run.sessionId && isStopped(run.sessionId)) {
        this.finishRun(run, { status: 'stopped' });
      }
    }
  }

  private finishRun(run: PersonalScheduleRun, result: PersonalScheduleExecuteResult): PersonalScheduleRun {
    const runIndex = this.runs.findIndex(({ id }) => id === run.id);
    const saved = this.runs[runIndex];
    if (saved && saved.status !== 'running') return saved;

    const now = new Date(this.clock.nowMs());
    const finished: PersonalScheduleRun = {
      ...run,
      sessionId: result.sessionId ?? run.sessionId,
      status: result.status ?? 'completed',
      finishedAt: now.toISOString(),
      summary: result.summary ?? null,
      error: result.error ?? null,
    };
    const taskIndex = this.tasks.findIndex(({ id }) => id === run.taskId);
    const task = this.tasks[taskIndex];
    if (task) {
      this.tasks[taskIndex] = {
        ...task,
        lastStatus: finished.status,
        lastSessionId: finished.sessionId ?? task.lastSessionId,
        lastError: finished.error,
        nextRunAt: task.enabled ? computeNextRunAt(task.schedule, now) : null,
        updatedAt: now.toISOString(),
      };
      this.persistTasks();
    }
    if (runIndex !== -1) this.runs[runIndex] = finished;
    this.persistRuns();
    return finished;
  }

  private async executeTask(
    taskId: string,
    trigger: 'schedule' | 'manual',
    executor: PersonalScheduleExecutor,
  ): Promise<PersonalScheduleRun> {
    this.assertWritesNotFrozen('执行定时任务');
    const idx = this.tasks.findIndex((t) => t.id === taskId);
    if (idx === -1) {
      throw notFound('PersonalScheduleTask', taskId);
    }
    const initialTask = this.tasks[idx]!;
    if (this.runningTaskIds.has(taskId)) {
      this.recordOverlapSkip(initialTask, trigger);
      throw validationError(`定时任务「${initialTask.name}」正在运行中，已阻止并发重入`);
    }

    this.runningTaskIds.add(taskId);
    const startedAtDate = new Date(this.clock.nowMs());
    const startedAt = startedAtDate.toISOString();
    const runId = `srun_${crypto.randomUUID().replace(/-/g, '')}`;

    const runningRun: PersonalScheduleRun = {
      id: runId,
      taskId: initialTask.id,
      taskName: initialTask.name,
      sessionId: null,
      trigger,
      status: 'running',
      startedAt,
      finishedAt: null,
      summary: null,
      error: null,
    };
    this.runs.unshift(runningRun);
    if (this.runs.length > MAX_RUN_HISTORY) {
      this.runs.length = MAX_RUN_HISTORY;
    }

    this.tasks[idx] = {
      ...initialTask,
      lastRunAt: startedAt,
      lastStatus: 'running',
      lastError: null,
      updatedAt: startedAt,
    };
    try {
      this.persistTasks();
      this.persistRuns();
    } catch (err) {
      this.runningTaskIds.delete(taskId);
      throw err;
    }

    const releaseWake = this.wakeLock?.acquire();
    try {
      const result = await executor(
        { ...this.tasks[idx]!, schedule: { ...this.tasks[idx]!.schedule } },
        { trigger, runId, attachSession: (sessionId) => { runningRun.sessionId = sessionId; } },
      );
      if (this.writesFrozen) {
        throw validationError('定时任务调度器已冻结写入，拒绝持久化在途任务完成结果');
      }
      return this.finishRun(runningRun, result ?? {});
    } catch (err) {
      if (this.writesFrozen) {
        // 冻结期间严禁落盘写 JSON，仅同步修正内存状态防止后续解冻误判为仍在运行
        const currentIdx = this.tasks.findIndex((t) => t.id === taskId);
        if (currentIdx !== -1 && this.tasks[currentIdx]!.lastStatus === 'running') {
          this.tasks[currentIdx] = {
            ...this.tasks[currentIdx]!,
            lastStatus: 'failed',
            lastError: '定时任务调度器已冻结写入，未持久化收尾结果',
          };
        }
        const runIdx = this.runs.findIndex((r) => r.id === runId);
        if (runIdx !== -1 && this.runs[runIdx]!.status === 'running') {
          this.runs[runIdx] = {
            ...this.runs[runIdx]!,
            status: 'failed',
            finishedAt: new Date(this.clock.nowMs()).toISOString(),
            error: '定时任务调度器已冻结写入，未持久化收尾结果',
          };
        }
        throw validationError(
          `定时任务调度器已冻结写入，拒绝持久化在途任务收尾状态：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return this.finishRun(runningRun, { status: 'failed', error: err instanceof Error ? err.message : String(err) });
    } finally {
      releaseWake?.();
      this.runningTaskIds.delete(taskId);
    }
  }
}
