import { expect, test } from 'vitest';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { PersonalScheduleService } from '../../src/core/scheduler/personal-schedule-service.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

test.each(['停止会话', '退出宿主'])('%s时，定时任务的运行记录和任务状态都保留 stopped', async (action) => {
  const started = Promise.withResolvers<string>();
  const unblock = Promise.withResolvers<void>();
  const harness = createIpcTestHarness({ providerPort: {
    name: 'schedule-stop-fixture', async *streamTurn(request) {
      started.resolve(request.sessionId);
      await unblock.promise;
      yield* [];
    },
  } });
  const { runtime } = harness;
  try {
    const task = runtime.savePersonalSchedule({ name: '定时停止', prompt: '运行检查', permissionMode: 'ask',
      schedule: { kind: 'interval', intervalMinutes: 10 } });
    const pending = runtime.runPersonalScheduleNow(task.id);
    const sessionId = await started.promise;
    if (action === '退出宿主') {
      runtime.dispose();
    } else {
      expect(runtime.service.stop(sessionId).stopped).toBe(true);
      unblock.resolve();
      await pending;
    }
    const reloaded = new PersonalScheduleService({ dataDir: runtime.layout.baseDataDir });
    expect(reloaded.listTasks()).toContainEqual(expect.objectContaining({ id: task.id, lastStatus: 'stopped', lastError: null }));
    expect(reloaded.listRuns()).toContainEqual(expect.objectContaining({ taskId: task.id, status: 'stopped', sessionId }));
    reloaded.dispose();
    unblock.resolve();
    await expect(pending).resolves.toMatchObject({ status: 'stopped', sessionId, error: null });
  } finally {
    unblock.resolve();
    await harness.cleanupAsync();
  }
});

test('退出时即使模型还卡在流中也会落库 stopped 并清掉本进程租约', async () => {
  const streaming = Promise.withResolvers<string>();
  const unblock = Promise.withResolvers<void>();
  const harness = createIpcTestHarness({ providerPort: {
    name: 'shutdown-fixture', async *streamTurn(request) {
      yield { type: 'text-delta', delta: '已输出的部分内容' };
      streaming.resolve(request.turnId);
      await unblock.promise;
    },
  } });
  const { runtime } = harness;
  const session = runtime.service.createSession({ workspaceRoot: runtime.layout.defaultWorkspaceDir });
  runtime.service.setSessionGoal({ sessionId: session.id, objective: '等待退出测试', continuation: true });
  const send = runtime.service.send({ sessionId: session.id, text: '开始', providerId: 'p', modelId: 'm' });
  const stopped = expect(send).rejects.toMatchObject({ code: 'ABORTED' });
  try {
    const turnId = await streaming.promise;
    runtime.dispose();
    const storage = new SqliteStorage({ dataDir: runtime.layout.storageDir, dbPath: runtime.layout.dbPath,
      workspaceRoots: [runtime.layout.defaultWorkspaceDir], requireTestMarker: true });
    try {
      expect(storage.getTurn(turnId)?.status).toBe('stopped');
      expect(storage.getSessionLease(session.id)).toBeNull();
      expect(storage.getSessionGoal(session.id)?.status).toBe('paused');
      expect(storage.listMessages(session.id, turnId).at(-1)).toMatchObject({ status: 'stopped', content: '已输出的部分内容' });
    } finally { storage.close(); }
  } finally {
    unblock.resolve();
    await stopped;
    await harness.cleanupAsync();
  }
});
