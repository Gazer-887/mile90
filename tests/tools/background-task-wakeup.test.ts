import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'vitest';
import { systemClock } from '../../src/core/clock.js';
import {
  BackgroundTaskManager,
  type BackgroundTaskFinishedEvent,
} from '../../src/core/tools/background-tasks.js';

/**
 * 后台任务结束通知防双响（M12-1）。
 *
 * 守的一条：**一次结束只通知一次**。`error` 与 `close` 可能先后触发，
 * 主动 `kill` 之后 `close` 也会来——通知两遍等于把主会话叫醒两次
 * （定时器按 `cancel_token` 精确取消，重复取消无所谓；但唤醒提示词会被喂两遍）。
 */

function waitForClose(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve) => {
    child.once('close', () => resolve());
    child.once('error', () => resolve());
  });
}

test('正常退出只通知一次；kill 之后再来的 close 不重复通知', async () => {
  const events: BackgroundTaskFinishedEvent[] = [];
  const manager = new BackgroundTaskManager({
    clock: systemClock,
    onFinished: (event) => events.push(event),
  });
  try {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 50)'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const task = manager.register({ sessionId: 'sess_a', command: 'node -e …', shell: 'cmd', cwd: '.', child });
    await waitForClose(child);
    // 给 close 回调一点时间落地。
    await new Promise((resolve) => setTimeout(resolve, 120));

    assert.equal(events.length, 1, `一次结束只能通知一次，实际 ${events.length}`);
    assert.equal(events[0]?.taskId, task.taskId);
    assert.equal(events[0]?.sessionId, 'sess_a');
    assert.equal(events[0]?.status, 'exited');
  } finally {
    manager.disposeAll();
  }
});

test('主动 kill 立刻通知一次，随后的 close 不再通知', async () => {
  const events: BackgroundTaskFinishedEvent[] = [];
  const manager = new BackgroundTaskManager({
    clock: systemClock,
    onFinished: (event) => events.push(event),
  });
  try {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 10_000)'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const task = manager.register({ sessionId: 'sess_b', command: 'node -e …', shell: 'cmd', cwd: '.', child });
    const killed = manager.kill(task.taskId);
    assert.equal(killed.status, 'killed');
    // kill 当场就通知：等着它的定时器该立刻被取消，而不是傻等到点。
    assert.equal(events.length, 1);
    assert.equal(events[0]?.status, 'killed');

    await waitForClose(child);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(events.length, 1, 'kill 之后的 close 不得再通知一次');
  } finally {
    manager.disposeAll();
  }
});

test('disposeAll 不发结束通知（进程要走了，唤醒主会话没有意义）', async () => {
  const events: BackgroundTaskFinishedEvent[] = [];
  const manager = new BackgroundTaskManager({
    clock: systemClock,
    onFinished: (event) => events.push(event),
  });
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 10_000)'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  manager.register({ sessionId: 'sess_c', command: 'node -e …', shell: 'cmd', cwd: '.', child });
  manager.disposeAll();
  await waitForClose(child);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(events, []);
});

test('晚绑定：attachFinishedListener 之后才开始通知', async () => {
  const events: BackgroundTaskFinishedEvent[] = [];
  const manager = new BackgroundTaskManager({ clock: systemClock });
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30)'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  manager.register({ sessionId: 'sess_d', command: 'node -e …', shell: 'cmd', cwd: '.', child });
  // 绑定前结束的不得补发（绑定是「从现在起」）。
  manager.attachFinishedListener((event) => events.push(event));
  await waitForClose(child);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(events.length, 1);
  manager.disposeAll();
});
