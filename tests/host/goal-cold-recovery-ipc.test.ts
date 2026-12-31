import assert from 'node:assert/strict';
import { test } from 'vitest';
import { IPC_CHANNELS as IPC } from '../../src/host/ipc-channels.js';
import type { GoalCheckpoint } from '../../src/shared/contracts.js';
import { createIpcTestHarness } from './ipc-test-harness.js';

test('冷恢复 IPC 读取本会话检查点，拒绝伪造参数，显式忽略后恢复提示消失', async () => {
  const h = createIpcTestHarness();
  try {
    const { service, storage, layout } = h.runtime;
    const workspaceRoot = layout.defaultWorkspaceDir;
    const session = service.createSession({ workspaceRoot, permissionMode: 'ask' });
    const other = service.createSession({ workspaceRoot, permissionMode: 'readOnly' });
    const goal = service.setSessionGoal({ sessionId: session.id, objective: '整理通知记录', continuation: true });
    assert.ok(goal);
    const key = `session:goalCheckpoint:${session.id}`;
    const checkpoint: GoalCheckpoint = {
      sessionId: session.id,
      objective: goal.objective,
      rounds: goal.rounds ?? 0,
      lastTurnId: null,
      summary: '通知记录已备份',
      touchedFiles: [],
      interrupted: true,
      updatedAt: goal.updatedAt,
    };
    storage.setAppState(key, checkpoint);
    const list = () => h.invoke<GoalCheckpoint[]>(IPC.SESSION_LIST_INTERRUPTED_GOALS);
    const listed = await list();
    assert.ok(listed.ok);
    assert.deepEqual(listed.data.map((item) => item.sessionId), [session.id]);
    assert.equal(listed.data[0]?.summary, checkpoint.summary);
    assert.equal((await h.invoke(IPC.SESSION_DISMISS_GOAL_CHECKPOINT, { sessionId: session.id, permissionMode: 'full' })).ok, false);
    assert.deepEqual(await list(), listed);
    assert.equal((await h.invoke(IPC.SESSION_CANCEL_GOAL_RETRY, { sessionId: other.id })).ok, true);
    assert.deepEqual(await list(), listed);
    assert.equal((await h.invoke(IPC.SESSION_DISMISS_GOAL_CHECKPOINT, { sessionId: session.id })).ok, true);
    assert.deepEqual(await list(), { ok: true, data: [] });
    assert.equal(storage.getSession(session.id)?.permissionMode, 'ask');
    assert.equal(storage.getSession(other.id)?.permissionMode, 'readOnly');
  } finally {
    await h.cleanupAsync();
  }
});
