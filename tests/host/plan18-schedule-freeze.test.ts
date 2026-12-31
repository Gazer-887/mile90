import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { PersonalScheduleService } from '../../src/core/scheduler/personal-schedule-service.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { writeMigrationCommittedMarker } from '../../src/host/data-dir.js';
import { createIsolatedDir, trackRuntime } from './plan18-migration-harness.js';

describe('Plan 18 Batch 1C: S05 schedule freeze & S29 new-session draft persistence', () => {
  test('S05: rejects save/toggle/delete/runNow on personal schedules after migration freeze and preserves tasks.json bytes', async () => {
    const { sourceDir, targetDir } = createIsolatedDir('jsll-s05-freeze-');
    const runtime = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir,
      }),
    );

    const created = runtime.savePersonalSchedule({
      name: '每日早报巡检',
      prompt: '汇总昨日工作进度',
      permissionMode: 'ask',
      enabled: true,
      schedule: { kind: 'daily', timeOfDay: '09:00' },
    });
    expect(created.id).toMatch(/^sched_/);

    const tasksPath = path.join(sourceDir, 'schedules', 'tasks.json');
    const runsPath = path.join(sourceDir, 'schedules', 'runs.json');
    expect(fs.existsSync(tasksPath)).toBe(true);
    const beforeBytes = fs.readFileSync(tasksPath);

    const migration = runtime.migrateDataDir(targetDir);
    expect(migration.migrated).toBe(true);
    expect(migration.dbVerified).toBe(true);

    expect(() =>
      runtime.savePersonalSchedule({
        name: '冻结后新增任务',
        prompt: '不应写入',
        permissionMode: 'ask',
        enabled: true,
        schedule: { kind: 'interval', intervalMinutes: 30 },
      }),
    ).toThrow(/冻结|只读|迁移/);

    expect(() => runtime.togglePersonalSchedule(created.id, false)).toThrow(/冻结|只读|迁移/);
    expect(() => runtime.deletePersonalSchedule(created.id)).toThrow(/冻结|只读|迁移/);
    await expect(runtime.runPersonalScheduleNow(created.id)).rejects.toThrow(/冻结|只读|迁移/);

    const afterBytes = fs.readFileSync(tasksPath);
    expect(afterBytes.equals(beforeBytes)).toBe(true);
    expect(fs.existsSync(runsPath)).toBe(false);
  });


  test('S05: disk-level committed marker also blocks schedule writes even without in-memory migrationFrozen', async () => {
    const { sourceDir, targetDir } = createIsolatedDir('jsll-s05-marker-');
    const runtime = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: sourceDir,
      }),
    );

    const created = runtime.savePersonalSchedule({
      name: '磁盘标记测试任务',
      prompt: '检查状态',
      permissionMode: 'ask',
      enabled: true,
      schedule: { kind: 'interval', intervalMinutes: 15 },
    });
    const tasksPath = path.join(sourceDir, 'schedules', 'tasks.json');
    const beforeBytes = fs.readFileSync(tasksPath);

    writeMigrationCommittedMarker(sourceDir, {
      previousDataDir: sourceDir,
      targetDataDir: targetDir,
      committedAt: new Date().toISOString(),
      pid: process.pid,
    });

    expect(() =>
      runtime.savePersonalSchedule({
        name: '标记后写入',
        prompt: '拒绝',
        permissionMode: 'ask',
        enabled: true,
        schedule: { kind: 'interval', intervalMinutes: 10 },
      }),
    ).toThrow(/只读待重启|迁移/);
    expect(() => runtime.togglePersonalSchedule(created.id, false)).toThrow(/只读待重启|迁移/);
    expect(() => runtime.deletePersonalSchedule(created.id)).toThrow(/只读待重启|迁移/);
    await expect(runtime.runPersonalScheduleNow(created.id)).rejects.toThrow(/只读待重启|迁移/);

    expect(fs.readFileSync(tasksPath).equals(beforeBytes)).toBe(true);
  });


  test('S05: in-flight scheduled run blocks migration preview/execution and freezeWrites rejects tail JSON persistence', async () => {
    const { sourceDir } = createIsolatedDir('jsll-s05-inflight-');

    // 1) PersonalScheduleService direct test: freezeWrites while an execution is in-flight
    const service = new PersonalScheduleService({ dataDir: sourceDir });
    const created = service.saveTask({
      name: '在途冻结测试',
      prompt: '运行中',
      permissionMode: 'ask',
      enabled: true,
      schedule: { kind: 'interval', intervalMinutes: 30 },
    });

    const tasksPath = path.join(sourceDir, 'schedules', 'tasks.json');
    const runsPath = path.join(sourceDir, 'schedules', 'runs.json');
    let resolveInFlight!: () => void;
    const inFlightPromise = service.runNow(
      created.id,
      () =>
        new Promise<{ sessionId: string; summary: string }>((resolve) => {
          resolveInFlight = () => resolve({ sessionId: 'sess_inflight', summary: 'done' });
        }),
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(service.getActiveRunCount()).toBe(1);
    const frozenTasksBytes = fs.readFileSync(tasksPath);
    const frozenRunsBytes = fs.readFileSync(runsPath);

    service.freezeWrites();
    expect(service.isWritesFrozen()).toBe(true);
    expect(service.getActiveRunCount()).toBe(1);

    resolveInFlight();
    await expect(inFlightPromise).rejects.toThrow(/冻结写入/);
    expect(service.getActiveRunCount()).toBe(0);
    // Neither tasks.json nor runs.json may be modified on disk after freezeWrites()
    expect(fs.readFileSync(tasksPath).equals(frozenTasksBytes)).toBe(true);
    expect(fs.readFileSync(runsPath).equals(frozenRunsBytes)).toBe(true);

    // Unfreeze recovers cleanly without leaving the task permanently stuck as 'running'
    service.unfreezeWrites();
    const rerun = await service.runNow(created.id, async () => ({
      sessionId: 'sess_after_unfreeze',
      summary: 'recovered',
    }));
    expect(rerun.status).toBe('completed');

    // 2) HostAppRuntime integration: getDataDirMigrationContext counts personalScheduleService.getActiveRunCount()
    const { sourceDir: rtSourceDir, targetDir: rtTargetDir } = createIsolatedDir('jsll-s05-rt-');
    const runtime = trackRuntime(
      createTestHostRuntime({
        kind: 'desktop',
        explicitDataDir: rtSourceDir,
      }),
    );
    const rtTask = runtime.savePersonalSchedule({
      name: '宿主在途计数测试',
      prompt: '执行中阻塞迁移',
      permissionMode: 'ask',
      enabled: true,
      schedule: { kind: 'interval', intervalMinutes: 60 },
    });

    let releaseRtRun!: () => void;
    const rtRunPromise = runtime.personalScheduleService.runNow(
      rtTask.id,
      () =>
        new Promise<void>((resolve) => {
          releaseRtRun = resolve;
        }),
    );
    await new Promise((r) => setTimeout(r, 20));

    // Even before any session turn exists in SQLite, activeTaskCount reflects the in-flight schedule run
    expect(runtime.getActiveTaskSummary().total).toBe(0);
    expect(runtime.personalScheduleService.getActiveRunCount()).toBe(1);
    const blockedPreview = runtime.previewDataDirMigration(rtTargetDir);
    expect(blockedPreview.canMigrate).toBe(false);
    expect(blockedPreview.activeTaskCount).toBeGreaterThanOrEqual(1);
    expect(() => runtime.migrateDataDir(rtTargetDir)).toThrow(/运行中的任务/);

    releaseRtRun();
    await rtRunPromise;
  });
});
