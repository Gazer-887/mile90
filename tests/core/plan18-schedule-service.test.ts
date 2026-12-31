import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { ClockPort } from '../../src/core/clock.js';
import {
  computeNextRunAt,
  parseCronExpression,
  PersonalScheduleService,
} from '../../src/core/scheduler/personal-schedule-service.js';

class MutableClock implements ClockPort {
  private currentMs: number;

  constructor(initial: Date) {
    this.currentMs = initial.getTime();
  }

  setDate(date: Date): void {
    this.currentMs = date.getTime();
  }

  advanceMs(ms: number): void {
    this.currentMs += ms;
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  nowMs(): number {
    return this.currentMs;
  }

  nowIso(): string {
    return new Date(this.currentMs).toISOString();
  }
}

const tempRoots: string[] = [];

function createTempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-sched-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    fs.rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe('PersonalScheduleService (Plan 18 · #4)', () => {
  test('同轮前一个任务执行期间停用的任务不会启动', async () => {
    const clock = new MutableClock(new Date(2026, 10, 25, 10));
    const service = new PersonalScheduleService({ dataDir: createTempDataDir(), clock });
    const add = (name: string) => service.saveTask({ name, prompt: '检查', permissionMode: 'readOnly',
      schedule: { kind: 'interval', intervalMinutes: 1 } });
    add('先执行');
    add('随后执行');
    const [first, second] = service.listTasks();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const visited: string[] = [];
    service.start(async task => {
      visited.push(task.id);
      started.resolve();
      await finish.promise;
    });
    try {
      clock.advanceMs(61_000);
      const tick = service.tick();
      await started.promise;
      service.toggleTask(second!.id, false);
      finish.resolve();
      await tick;
      expect(visited).toEqual([first!.id]);
    } finally {
      finish.resolve();
      service.dispose();
    }
  });
  test('computes nextRunAt accurately for interval, daily, weekly, and 5-field cron', () => {
    const base = new Date(2026, 10, 25, 9, 30, 0, 0); // Wed 2026-11-25 09:30 local

    // interval
    const nextInterval = new Date(computeNextRunAt({ kind: 'interval', intervalMinutes: 15 }, base));
    expect(nextInterval.getTime() - base.getTime()).toBe(15 * 60_000);

    // daily: later today vs tomorrow
    const nextDailySameDay = new Date(computeNextRunAt({ kind: 'daily', timeOfDay: '14:05' }, base));
    expect(nextDailySameDay.getDate()).toBe(25);
    expect(nextDailySameDay.getHours()).toBe(14);
    expect(nextDailySameDay.getMinutes()).toBe(5);

    const nextDailyTomorrow = new Date(computeNextRunAt({ kind: 'daily', timeOfDay: '08:00' }, base));
    expect(nextDailyTomorrow.getDate()).toBe(26);
    expect(nextDailyTomorrow.getHours()).toBe(8);
    expect(nextDailyTomorrow.getMinutes()).toBe(0);

    // weekly: Fri (5) -> 2026-11-27
    const nextWeekly = new Date(
      computeNextRunAt({ kind: 'weekly', daysOfWeek: [1, 5], timeOfDay: '10:00' }, base),
    );
    expect(nextWeekly.getDay()).toBe(5);
    expect(nextWeekly.getDate()).toBe(27);
    expect(nextWeekly.getHours()).toBe(10);

    // cron: "0,30 10 * * 1-5" -> 2026-11-25 10:00
    const nextCron = new Date(computeNextRunAt({ kind: 'cron', cronExpr: '0,30 10 * * 1-5' }, base));
    expect(nextCron.getDate()).toBe(25);
    expect(nextCron.getHours()).toBe(10);
    expect(nextCron.getMinutes()).toBe(0);

    // cron: "*/20 9 * * *" -> 2026-11-25 09:40
    const nextCronStep = new Date(computeNextRunAt({ kind: 'cron', cronExpr: '*/20 9 * * *' }, base));
    expect(nextCronStep.getHours()).toBe(9);
    expect(nextCronStep.getMinutes()).toBe(40);

    expect(() => parseCronExpression('invalid cron')).toThrow(/5 段/);
    expect(() => parseCronExpression('65 * * * *')).toThrow(/超出范围/);
  });

  test('persists tasks/runs atomically as UTF-8 without BOM, supports CRUD, toggle, runNow, and 200-run cap', async () => {
    const dataDir = createTempDataDir();
    const clock = new MutableClock(new Date(2026, 10, 25, 9, 0, 0, 0));
    const service = new PersonalScheduleService({ dataDir, clock });

    const created = service.saveTask({
      name: '每日晨报',
      projectId: 'proj_1',
      workspaceRoot: 'F:/demo-ws',
      prompt: '总结昨日 git 提交',
      providerId: 'openai',
      modelId: 'gpt-4o',
      permissionMode: 'readOnly',
      schedule: { kind: 'daily', timeOfDay: '09:30' },
    });
    expect(created.enabled).toBe(true);
    expect(created.lastStatus).toBe('idle');
    expect(created.nextRunAt).toBeTruthy();

    const tasksFile = path.join(dataDir, 'schedules', 'tasks.json');
    const rawTasksBuf = fs.readFileSync(tasksFile);
    expect(rawTasksBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);

    // Toggle off & back on
    const disabled = service.toggleTask(created.id, false);
    expect(disabled.enabled).toBe(false);
    expect(disabled.nextRunAt).toBeNull();
    const reenabled = service.toggleTask(created.id, true);
    expect(reenabled.enabled).toBe(true);
    expect(reenabled.nextRunAt).toBeTruthy();

    // Update task
    const updated = service.saveTask({
      id: created.id,
      name: '每日晨报 v2',
      prompt: '总结昨日提交与待办',
      permissionMode: 'ask',
      schedule: { kind: 'interval', intervalMinutes: 10 },
    });
    expect(updated.name).toBe('每日晨报 v2');
    expect(updated.permissionMode).toBe('ask');

    // Manual runNow success + failure
    const run1 = await service.runNow(created.id, async () => ({
      sessionId: 'sess_sched_1',
      summary: '已完成晨报汇总',
    }));
    expect(run1.status).toBe('completed');
    expect(run1.trigger).toBe('manual');
    expect(run1.sessionId).toBe('sess_sched_1');

    const run2 = await service.runNow(created.id, async () => {
      throw new Error('网络超时');
    });
    expect(run2.status).toBe('failed');
    expect(run2.error).toBe('网络超时');

    const overview = service.getOverview();
    expect(overview.tasks[0]!.lastStatus).toBe('failed');
    expect(overview.tasks[0]!.lastSessionId).toBe('sess_sched_1');
    expect(overview.runs).toHaveLength(2);

    // Reload from disk verifies persistence
    const reloaded = new PersonalScheduleService({ dataDir, clock });
    expect(reloaded.listTasks()).toHaveLength(1);
    expect(reloaded.listRuns()).toHaveLength(2);

    expect(reloaded.deleteTask(created.id)).toEqual({ deleted: true });
    expect(reloaded.listTasks()).toHaveLength(0);
  });

  test('enforces single-task non-reentrant concurrency guard during tick() and runNow() and caps runs at 200', async () => {
    const dataDir = createTempDataDir();
    const clock = new MutableClock(new Date(2026, 10, 25, 10, 0, 0, 0));
    const service = new PersonalScheduleService({ dataDir, clock });

    const task = service.saveTask({
      name: '每分钟巡检',
      prompt: '检查状态',
      permissionMode: 'readOnly',
      schedule: { kind: 'interval', intervalMinutes: 1 },
    });

    let resolveExecution!: () => void;
    let execCount = 0;
    service.start(async () => {
      execCount += 1;
      await new Promise<void>((resolve) => {
        resolveExecution = resolve;
      });
      return { sessionId: `sess_${execCount}` };
    });

    // Advance past nextRunAt and start first tick (remains running)
    clock.advanceMs(61_000);
    const firstTick = service.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(service.isTaskRunning(task.id)).toBe(true);
    expect(execCount).toBe(1);

    // Overlapping manual runNow must be rejected
    await expect(service.runNow(task.id)).rejects.toThrow(/并发重入/);
    expect(service.getOverlapSkipCount(task.id)).toBe(1);
    expect(execCount).toBe(1);

    // Finish first execution
    resolveExecution();
    await firstTick;
    service.stop();
    expect(service.isTaskRunning(task.id)).toBe(false);

    // Verify 200-run cap
    for (let i = 0; i < 205; i += 1) {
      await service.runNow(task.id, async () => ({ sessionId: `s_${i}` }));
    }
    expect(service.listRuns()).toHaveLength(200);
  });
});
